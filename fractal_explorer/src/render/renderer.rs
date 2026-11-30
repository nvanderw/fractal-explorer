use std::collections::HashMap;
use std::ops::ControlFlow;
use std::sync::{Arc, Mutex, mpsc};

use super::config::RenderConfig;
use super::frame::{FrameState, SplitLine, cropped_regions};
use super::gpu::{self, GpuJob, GpuLink, GpuScene};
use super::pass::PASSES;
use super::task::{RenderResult, RenderTask, RenderWork, TaskControl};
use super::view::PixelView;
use crate::cartesian_space::{CartesianSpace, Point, Rect, Size};
use crate::fractals::ReferenceOrbit;
use crate::safe_image::{SafeImage, SafeImageView};
use crate::thread_worker::{CompletionHandler, ThreadWorker};

const INITIAL_BOUNDS: Rect<f64> = Rect::new(Point::new(-2.0, -2.0), Size::new(4.0, 4.0));
const ZOOM_SENSITIVITY: f64 = 0.001;

#[derive(Clone, Copy, Debug)]
pub enum Command {
  SetSize { size: Size<u32> },
  Pan { offset: Point<f64> },
  Zoom { center: Point<f64>, delta: f64 },
  ResetView,
  SyncConfig,
}

#[derive(Debug)]
pub enum Message {
  Render { command: Command },
  WorkerAvailable { worker_id: usize, result: RenderResult },
  Pause,
  Shutdown,
}

#[derive(Debug)]
struct ViewportState {
  image: Arc<SafeImage>,
  cartesian_space: CartesianSpace,
}

impl ViewportState {
  fn new(size: Size<u32>) -> Self {
    Self { image: Arc::new(SafeImage::new(size)), cartesian_space: CartesianSpace::new(size, INITIAL_BOUNDS) }
  }

  fn set_size(&mut self, size: Size<u32>) -> bool {
    if self.image.size() == size {
      return false;
    }
    self.image = Arc::new(SafeImage::new(size));
    self.cartesian_space.set_image_size(size);
    true
  }

  fn update_space(&mut self, mutate: impl FnOnce(&mut CartesianSpace)) -> bool {
    let before = self.cartesian_space.clone();
    mutate(&mut self.cartesian_space);
    self.cartesian_space != before
  }
}

fn partition_view(view: SafeImageView, thread_count: usize) -> (Vec<SafeImageView>, Vec<SplitLine>) {
  let mut sub_images = vec![view];
  let mut initial_splits = Vec::with_capacity(thread_count.saturating_sub(1));

  while sub_images.len() < thread_count {
    let (index, _) =
      sub_images.iter().enumerate().max_by_key(|(_, img)| img.bounds().size.area()).expect("images vector is empty");
    if sub_images[index].bounds().size.area() <= 1 {
      break;
    }
    let (left, right) = sub_images.remove(index).split_longest_axis();
    initial_splits.push(SplitLine::between(left.bounds(), right.bounds()));
    sub_images.push(left);
    sub_images.push(right);
  }

  (sub_images, initial_splits)
}

#[derive(Debug)]
struct ActiveTask {
  control: Arc<TaskControl>,
  bounds: Rect<u32>,
}

#[derive(Debug)]
pub struct Renderer {
  config: RenderConfig,
  shared_config: Arc<Mutex<RenderConfig>>,
  viewport: Option<ViewportState>,
  frame_state: Arc<Mutex<FrameState>>,
  has_valid_render: bool,
  workers: Box<[ThreadWorker<RenderTask>]>,
  gpu: Option<Arc<GpuLink>>,
  gpu_in_use: bool,
  scene: Option<Arc<GpuScene>>,
  view: Option<PixelView>,
  receiver: mpsc::Receiver<Message>,
  available_workers: Vec<usize>,
  active_tasks: HashMap<usize, ActiveTask>,
}

impl Renderer {
  /// Workers are spawned by the caller because browsers only start nested threads from a thread that is not blocked.
  pub fn spawn_workers(max_threads: usize, sender: &mpsc::Sender<Message>) -> Box<[ThreadWorker<RenderTask>]> {
    (0..max_threads)
      .map(|id| {
        let completion_handler = WorkerCompletionHandler { sender: sender.clone() };
        ThreadWorker::spawn(id, completion_handler).expect("failed to spawn ThreadWorker")
      })
      .collect::<Vec<_>>()
      .into_boxed_slice()
  }

  pub fn new(
    shared_config: Arc<Mutex<RenderConfig>>,
    frame_state: Arc<Mutex<FrameState>>,
    workers: Box<[ThreadWorker<RenderTask>]>,
    gpu: Option<Arc<GpuLink>>,
    receiver: mpsc::Receiver<Message>,
  ) -> Self {
    let config = shared_config.lock().expect("failed to lock render config").clone();
    let available_workers = (0..workers.len() + usize::from(gpu.is_some())).collect();

    Self {
      config,
      shared_config,
      viewport: None,
      frame_state,
      has_valid_render: false,
      workers,
      gpu,
      gpu_in_use: false,
      scene: None,
      view: None,
      receiver,
      available_workers,
      active_tasks: HashMap::new(),
    }
  }

  pub fn run(&mut self) {
    while let Ok(message) = self.receiver.recv() {
      let flow = match message {
        Message::Render { command } => self.handle_command(command),
        Message::WorkerAvailable { worker_id, result } => {
          self.handle_worker_result(worker_id, result);
          ControlFlow::Continue(())
        }
        Message::Pause => self.handle_pause(),
        Message::Shutdown => {
          let _ = self.cancel_and_drain_workers();
          ControlFlow::Break(())
        }
      };
      if flow.is_break() {
        break;
      }
    }
  }

  /// The GPU is worker `workers.len()`, one past the last CPU thread.
  fn gpu_id(&self) -> usize {
    self.workers.len()
  }

  /// Whether the render in progress runs on the GPU: it exists, is switched on, and f32 can still resolve the zoom depth.
  const fn gpu_active(&self) -> bool {
    self.gpu_in_use
  }

  fn worker_limit(&self) -> usize {
    self.config.thread_count() + usize::from(self.gpu_active())
  }

  fn release_worker(&mut self, worker_id: usize) {
    self.available_workers.push(worker_id);
  }

  /// Takes any idle worker. The GPU sits in the same pool as the CPU threads and is skipped only while it is switched off.
  fn take_worker(&mut self) -> usize {
    let (gpu_id, gpu_active) = (self.gpu_id(), self.gpu_active());
    let position = self.available_workers.iter().rposition(|&id| id != gpu_id || gpu_active).expect("no available worker");
    self.available_workers.remove(position)
  }

  fn all_workers_idle(&self) -> bool {
    self.available_workers.len() == self.workers.len() + usize::from(self.gpu.is_some())
  }

  fn active_controls(&self) -> impl Iterator<Item = Arc<TaskControl>> + '_ {
    self.active_tasks.values().map(|task| Arc::clone(&task.control))
  }

  fn handle_worker_result(&mut self, worker_id: usize, result: RenderResult) {
    match result {
      RenderResult::Split { split } => {
        let previous_bounds = self.active_tasks.get(&worker_id).expect("split worker must be active").bounds;
        let left_bounds = split.left_work.image().bounds();
        self.start_worker(worker_id, split.left_work);
        let (split_line, remaining_bounds) = match split.right_work {
          Some(right_work) => {
            assert!(self.active_tasks.len() < self.worker_limit(), "split exceeded the configured worker limit");
            let right_bounds = right_work.image().bounds();
            let (split_seam, combined_bounds) = SplitLine::between_and_union(left_bounds, right_bounds);
            let other_worker_id = self.take_worker();
            self.start_worker(other_worker_id, right_work);
            (Some(split_seam), combined_bounds)
          }
          None => (None, left_bounds),
        };

        self.schedule_splits();
        self.frame_state.lock().expect("failed to lock frame state").record_split(
          self.active_controls(),
          split_line,
          cropped_regions(previous_bounds, remaining_bounds),
        );
      }
      RenderResult::Complete => {
        let completed_bounds = self.active_tasks.remove(&worker_id).expect("completed worker must be active").bounds;
        self.release_worker(worker_id);
        if !self.active_tasks.is_empty() {
          self.schedule_splits();
        }
        self.frame_state.lock().expect("failed to lock frame state").complete_task(self.active_controls(), completed_bounds);
      }
      RenderResult::Cancelled => unreachable!("Cancelled results only occur in wait_for_workers"),
    }
  }

  fn schedule_splits(&self) {
    let min_split_samples = PASSES[self.config.passes.last_pass()].samples_per_pixel();
    let mut splits_in_flight = self.active_tasks.values().filter(|task| task.control.is_splitting()).count();

    while self.active_tasks.len() + splits_in_flight < self.worker_limit() {
      let Some(slowest_task) = self
        .active_tasks
        .values()
        .filter(|task| task.control.can_split_above(min_split_samples))
        .max_by_key(|task| task.control.samples_remaining())
      else {
        break;
      };
      // Recreating `TaskControl` in `start_worker` makes racing against natural task completion harmless.
      slowest_task.control.request_split();
      splits_in_flight += 1;
    }
  }

  fn handle_command(&mut self, command: Command) -> ControlFlow<()> {
    let changed = self.apply_command(command);
    if !changed && (self.has_valid_render || self.viewport.is_none()) {
      return ControlFlow::Continue(());
    }
    self.drain_and_finish(true)
  }

  fn handle_pause(&mut self) -> ControlFlow<()> {
    if self.active_tasks.is_empty() {
      return ControlFlow::Continue(());
    }
    self.drain_and_finish(false)
  }

  fn drain_and_finish(&mut self, mut should_render: bool) -> ControlFlow<()> {
    for message in self.cancel_and_drain_workers() {
      match message {
        Message::Render { command } => {
          let _ = self.apply_command(command);
          should_render = true;
        }
        Message::Pause => should_render = false,
        Message::Shutdown => return ControlFlow::Break(()),
        Message::WorkerAvailable { .. } => unreachable!("wait_for_workers does not return WorkerAvailable messages"),
      }
    }

    if !should_render {
      self.has_valid_render = false;
      self.frame_state.lock().expect("failed to lock frame state").abort_render();
    } else if self.viewport.is_some() {
      self.render();
    }
    ControlFlow::Continue(())
  }

  fn cancel_and_drain_workers(&mut self) -> Vec<Message> {
    for task in self.active_tasks.values() {
      task.control.request_cancel();
    }
    let messages = self.wait_for_workers();
    self.active_tasks.clear();
    messages
  }

  fn apply_command(&mut self, command: Command) -> bool {
    match command {
      Command::SetSize { size } => {
        if let Some(viewport) = &mut self.viewport {
          viewport.set_size(size)
        } else {
          self.viewport = Some(ViewportState::new(size));
          true
        }
      }
      Command::Pan { offset } => self.update_viewport_space(|space| space.translate(Point::new(-offset.x, -offset.y))),
      Command::Zoom { center, delta } => self.update_viewport_space(|space| space.zoom(center, -delta * ZOOM_SENSITIVITY)),
      Command::ResetView => self.update_viewport_space(|space| space.set_bounds(INITIAL_BOUNDS)),
      Command::SyncConfig => {
        let latest = self.shared_config.lock().expect("failed to lock render config").clone();
        if self.config == latest {
          return false;
        }
        self.config = latest;
        true
      }
    }
  }

  fn update_viewport_space(&mut self, mutate: impl FnOnce(&mut CartesianSpace)) -> bool {
    self.viewport.as_mut().is_some_and(|viewport| viewport.update_space(mutate))
  }

  /// Blocks until all workers are available, collecting any other messages received in the meantime.
  fn wait_for_workers(&mut self) -> Vec<Message> {
    let mut messages = Vec::new();
    while !self.all_workers_idle() {
      let message = self.receiver.recv().expect("failed to receive message");
      match message {
        Message::WorkerAvailable { worker_id, result: _ } => self.release_worker(worker_id),
        _ => messages.push(message),
      }
    }
    messages.extend(self.receiver.try_iter());
    messages
  }

  fn render(&mut self) {
    let viewport = self.viewport.as_ref().expect("render requires initialized viewport");
    let (image, space) = (Arc::clone(&viewport.image), viewport.cartesian_space.clone());
    self.gpu_in_use = self.gpu.is_some() && self.config.gpu_active() && space.scale_inv() >= gpu::MIN_SCALE;
    let orbit = (space.is_deep() || self.gpu_in_use).then(|| Arc::new(self.reference_orbit(&space)));
    let size = image.size();
    self.view = Some(PixelView::new(&space, size.width, size.height, orbit.as_ref()));
    if let Some(orbit) = orbit.as_ref().filter(|_| self.gpu_in_use) {
      self.scene = Some(Arc::new(GpuScene::new(&self.config, &space, orbit, size)));
    }
    let (sub_images, initial_splits) = partition_view(image.as_view(), self.worker_limit());

    for sub_image in sub_images {
      let worker_id = self.take_worker();
      self.start_worker(worker_id, RenderWork::new(sub_image, self.config.strategy, self.config.passes));
    }

    self.has_valid_render = true;
    self.frame_state.lock().expect("failed to lock frame state").start_render(image, self.active_controls(), initial_splits);
  }

  /// One high-precision orbit per render; shallow views keep the cheap `f64` orbit.
  fn reference_orbit(&self, space: &CartesianSpace) -> ReferenceOrbit {
    let (fractal, max_iterations) = (self.config.fractal, self.config.max_iterations);
    if space.is_deep() {
      return ReferenceOrbit::deep(fractal, space.center(), max_iterations);
    }
    ReferenceOrbit::shallow(fractal, Point::new(space.center().x.to_f64(), space.center().y.to_f64()), max_iterations)
  }

  fn start_worker(&mut self, worker_id: usize, work: RenderWork) {
    let view = self.view.clone().expect("worker task requires a view");
    let bounds = work.image().bounds();
    let can_split = bounds.size.area() > 1;
    if worker_id == self.gpu_id() {
      let control = Arc::new(TaskControl::new(work.banded_remaining_samples(self.config.passes), can_split));
      let scene = Arc::clone(self.scene.as_ref().expect("gpu work requires a scene"));
      self.gpu.as_ref().expect("gpu worker exists").submit(GpuJob::new(scene, &work, Arc::clone(&control)));
      let _ = self.active_tasks.insert(worker_id, ActiveTask { control, bounds });
      return;
    }

    let control = Arc::new(TaskControl::new(work.count_remaining_samples(self.config.passes), can_split));
    let task = RenderTask { config: self.config.clone(), work, view, control: Arc::clone(&control) };

    self.workers[worker_id].work_on(task).expect("failed to work on task");
    let _ = self.active_tasks.insert(worker_id, ActiveTask { control, bounds });
  }
}

#[derive(Debug)]
struct WorkerCompletionHandler {
  sender: mpsc::Sender<Message>,
}

impl CompletionHandler<RenderTask> for WorkerCompletionHandler {
  fn on_complete(&self, worker_id: usize, result: RenderResult) {
    self.sender.send(Message::WorkerAvailable { worker_id, result }).expect("failed to send worker available message");
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  fn test_renderer(max_threads: usize, thread_count: usize) -> Renderer {
    let (sender, receiver) = mpsc::channel();
    let mut config = RenderConfig::new(max_threads);
    config.set_thread_count(thread_count);
    let shared_config = Arc::new(Mutex::new(config));
    let frame_state = Arc::new(Mutex::new(FrameState::new()));
    let workers = Renderer::spawn_workers(max_threads, &sender);
    let mut renderer = Renderer::new(shared_config, frame_state, workers, None, receiver);
    let _ = renderer.apply_command(Command::SetSize { size: Size::new(16, 16) });
    let space = renderer.viewport.as_ref().expect("viewport exists after SetSize").cartesian_space.clone();
    renderer.view = Some(PixelView::shallow(&space));
    renderer
  }

  fn active_task(control: Arc<TaskControl>) -> ActiveTask {
    ActiveTask { control, bounds: Rect::new(Point::new(0, 0), Size::new(16, 16)) }
  }

  #[test]
  fn test_schedule_splits_skips_already_splitting_tasks_and_respects_thread_cap() {
    let mut renderer = test_renderer(4, 4);

    let control_0 = Arc::new(TaskControl::new(1_000, true));
    let control_1 = Arc::new(TaskControl::new(500, true));
    let _ = renderer.active_tasks.insert(0, active_task(Arc::clone(&control_0)));
    let _ = renderer.active_tasks.insert(1, active_task(Arc::clone(&control_1)));

    renderer.schedule_splits();
    assert!(control_0.is_splitting());
    assert!(control_1.is_splitting());

    let control_2 = Arc::new(TaskControl::new(9_000, true));
    let _ = renderer.active_tasks.insert(2, active_task(Arc::clone(&control_2)));
    renderer.schedule_splits();
    assert!(!control_2.is_splitting());
  }

  #[test]
  fn test_schedule_splits_ignores_single_pixel_and_final_pixel_tasks() {
    let mut renderer = test_renderer(4, 4);

    let single_pixel = Arc::new(TaskControl::new(10_000, false));
    let final_pixel = Arc::new(TaskControl::new(PASSES[renderer.config.passes.last_pass()].samples_per_pixel(), true));
    let _ = renderer.active_tasks.insert(0, active_task(Arc::clone(&single_pixel)));
    let _ = renderer.active_tasks.insert(1, active_task(Arc::clone(&final_pixel)));

    renderer.schedule_splits();
    assert!(!single_pixel.is_splitting());
    assert!(!final_pixel.is_splitting());
  }

  #[test]
  fn test_render_publishes_initial_splits_and_abort_restarts_on_reconnect_resize() {
    let mut renderer = test_renderer(4, 4);
    let size = Size::new(16, 16);
    let mut last_idle = None;

    renderer.render();
    let active_snapshot =
      renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("snapshot");
    assert_eq!(active_snapshot.render_id, 1);
    assert_eq!(active_snapshot.splits.len(), 3);

    assert!(renderer.handle_pause().is_continue());
    assert!(renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).is_none());

    assert!(renderer.handle_command(Command::SetSize { size }).is_continue());
    let restarted = renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("restarted");
    assert_eq!(restarted.render_id, 2);
    assert!(renderer.handle_pause().is_continue());
  }

  #[test]
  fn test_idle_pause_and_reachable_noop_commands_preserve_render() {
    let mut renderer = test_renderer(2, 2);
    let size = Size::new(16, 16);
    let mut last_idle = None;

    assert!(renderer.handle_command(Command::SetSize { size }).is_continue());
    assert!(renderer.handle_command(Command::ResetView).is_continue());
    assert!(renderer.handle_command(Command::SetSize { size }).is_continue());
    assert_eq!(
      renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("snapshot").render_id,
      1
    );

    let _ = renderer.cancel_and_drain_workers();
    renderer.frame_state.lock().expect("lock frame state").complete_task([], Rect::new(Point::new(0, 0), size));
    assert_eq!(
      renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("idle snapshot").render_id,
      1
    );

    assert!(renderer.handle_pause().is_continue());
    assert!(renderer.handle_command(Command::SetSize { size }).is_continue());

    let mut refreshed_client_last_idle = None;
    let refreshed = renderer
      .frame_state
      .lock()
      .expect("lock frame state")
      .snapshot(size, &mut refreshed_client_last_idle)
      .expect("refreshed client reuses completed render");
    assert_eq!(refreshed.render_id, 1);

    for _ in 0..60 {
      let _ = renderer.apply_command(Command::Zoom { center: Point::new(4.0, 4.0), delta: -500.0 });
    }
    assert!(renderer.apply_command(Command::Zoom { center: Point::new(4.0, 4.0), delta: -500.0 }), "zoom has no depth floor");
    assert!(!renderer.apply_command(Command::Pan { offset: Point::new(0.0, 0.0) }));
  }

  #[test]
  fn test_sync_config_deduplication_and_idle_burst_coalescing() {
    let (sender, receiver) = mpsc::channel();
    let shared_config = Arc::new(Mutex::new(RenderConfig::new(2)));
    let frame_state = Arc::new(Mutex::new(FrameState::new()));
    let workers = Renderer::spawn_workers(2, &sender);
    let mut renderer = Renderer::new(Arc::clone(&shared_config), frame_state, workers, None, receiver);
    let size = Size::new(16, 16);
    let mut last_idle = None;

    shared_config.lock().expect("lock config").max_iterations = 250;
    sender.send(Message::Render { command: Command::SyncConfig }).expect("send sync #2");
    sender.send(Message::Render { command: Command::Pan { offset: Point::new(2.0, 0.0) } }).expect("send pan");

    assert!(renderer.handle_command(Command::SetSize { size }).is_continue());
    assert_eq!(renderer.config.max_iterations, 250);
    assert_eq!(
      renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("snapshot").render_id,
      1
    );

    assert!(renderer.handle_command(Command::SyncConfig).is_continue());
    assert_eq!(
      renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("snapshot").render_id,
      1
    );
    assert!(renderer.handle_pause().is_continue());
  }

  #[test]
  fn test_cropped_split_and_completion_cover_viewport_exactly_once() {
    let mut renderer = test_renderer(2, 2);
    let size = Size::new(10, 10);
    let _ = renderer.apply_command(Command::SetSize { size });
    let image = Arc::clone(&renderer.viewport.as_ref().expect("viewport").image);

    let worker_id = renderer.available_workers.pop().expect("worker 0");
    let control = Arc::new(TaskControl::new(100, true));
    let full_bounds = Rect::new(Point::new(0, 0), size);
    let _ = renderer.active_tasks.insert(worker_id, ActiveTask { control: Arc::clone(&control), bounds: full_bounds });
    renderer.frame_state.lock().expect("lock frame state").start_render(Arc::clone(&image), [control], Vec::new());

    let cropped = image.as_view().crop(Rect::new(Point::new(2, 4), Size::new(8, 6)));
    let (left_view, right_view) = cropped.split_vertically();
    let split = super::super::task::SplitWork {
      left_work: RenderWork::new(left_view, renderer.config.strategy, renderer.config.passes),
      right_work: Some(RenderWork::new(right_view, renderer.config.strategy, renderer.config.passes)),
    };
    renderer.handle_worker_result(worker_id, RenderResult::Split { split: Box::new(split) });

    let mut completed = Vec::new();
    let mut last_idle = None;
    let first_snapshot = renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle).expect("snap");
    assert_eq!(first_snapshot.splits.len(), 1);
    completed.extend(first_snapshot.completed);

    while !renderer.active_tasks.is_empty() {
      let Message::WorkerAvailable { worker_id: done_id, result } = renderer.receiver.recv().expect("worker message") else {
        continue;
      };
      renderer.handle_worker_result(done_id, result);
      let snapshot = renderer.frame_state.lock().expect("lock frame state").snapshot(size, &mut last_idle);
      if let Some(snapshot) = snapshot {
        completed.extend(snapshot.completed);
      }
    }

    let mut coverage = vec![0_u8; usize::try_from(size.area()).expect("area fits")];
    for rect in completed {
      for y in rect.origin.y..(rect.origin.y + rect.size.height) {
        for x in rect.origin.x..(rect.origin.x + rect.size.width) {
          coverage[(y * size.width + x) as usize] += 1;
        }
      }
    }
    assert!(coverage.into_iter().all(|count| count == 1));
  }
}
