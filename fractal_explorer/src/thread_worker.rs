use std::sync::mpsc;
use std::{io, thread};

/// Starts a named thread; wasm threads are created by JS (see `wasm_threads`) and cannot be joined.
#[cfg_attr(target_arch = "wasm32", expect(clippy::unnecessary_wraps, reason = "JS thread creation cannot fail here"))]
pub fn spawn_thread(name: &str, job: impl FnOnce() + Send + 'static) -> io::Result<Option<thread::JoinHandle<()>>> {
  #[cfg(not(target_arch = "wasm32"))]
  {
    thread::Builder::new().name(name.to_owned()).spawn(job).map(Some)
  }
  #[cfg(target_arch = "wasm32")]
  {
    crate::wasm_threads::spawn(name, Box::new(job));
    Ok(None)
  }
}

pub trait Task: Send + 'static {
  type Output: Send;
  fn run(self) -> Self::Output;
}

pub trait CompletionHandler<T: Task>: Send + 'static {
  fn on_complete(&self, worker_id: usize, result: T::Output);
}

/// A worker thread with a capacity-1 task channel managed by a single orchestrator.
#[derive(Debug)]
pub struct ThreadWorker<T> {
  task_sender: Option<mpsc::SyncSender<T>>,
  join_handle: Option<thread::JoinHandle<()>>,
}

impl<T> ThreadWorker<T>
where
  T: Task,
{
  pub fn spawn<C>(id: usize, completion_handler: C) -> io::Result<Self>
  where
    C: CompletionHandler<T>,
  {
    let (task_sender, task_receiver) = mpsc::sync_channel::<T>(1);

    let join_handle = spawn_thread(&format!("ThreadWorker {id}"), move || {
      while let Ok(task) = task_receiver.recv() {
        let result = task.run();
        completion_handler.on_complete(id, result);
      }
    })?;

    Ok(Self { task_sender: Some(task_sender), join_handle })
  }

  pub fn work_on(&self, task: T) -> Result<(), mpsc::TrySendError<T>> {
    self.task_sender.as_ref().expect("worker channel open before drop").try_send(task)
  }
}

impl<T> Drop for ThreadWorker<T> {
  fn drop(&mut self) {
    drop(self.task_sender.take());
    if let Some(join_handle) = self.join_handle.take() {
      let _ = join_handle.join();
    }
  }
}

#[cfg(test)]
mod tests {
  use std::sync::atomic::{AtomicBool, Ordering};
  use std::sync::{Arc, Barrier};

  use super::*;

  struct MultiplyTask {
    value: u32,
  }

  impl Task for MultiplyTask {
    type Output = u32;

    fn run(self) -> Self::Output {
      self.value * 2
    }
  }

  struct BlockingTask {
    started: Arc<Barrier>,
    release: Arc<Barrier>,
  }

  impl Task for BlockingTask {
    type Output = ();

    fn run(self) -> Self::Output {
      let _ = self.started.wait();
      let _ = self.release.wait();
    }
  }

  struct ChannelHandler<T> {
    sender: mpsc::Sender<(usize, T)>,
  }

  impl<T: Task> CompletionHandler<T> for ChannelHandler<T::Output> {
    fn on_complete(&self, worker_id: usize, result: T::Output) {
      let _ = self.sender.send((worker_id, result));
    }
  }

  struct DropTrackerHandler {
    dropped: Arc<AtomicBool>,
  }

  impl Drop for DropTrackerHandler {
    fn drop(&mut self) {
      self.dropped.store(true, Ordering::SeqCst);
    }
  }

  impl<T: Task> CompletionHandler<T> for DropTrackerHandler {
    fn on_complete(&self, _worker_id: usize, _result: T::Output) {}
  }

  #[test]
  fn test_thread_worker_executes_tasks_and_reports_id() {
    let (sender, receiver) = mpsc::channel();
    let worker = ThreadWorker::spawn(7, ChannelHandler { sender }).expect("spawn worker");

    worker.work_on(MultiplyTask { value: 21 }).expect("submit task");
    assert_eq!(receiver.recv().expect("receive completion"), (7, 42));
  }

  #[test]
  fn test_thread_worker_joins_cleanly_on_drop() {
    let dropped = Arc::new(AtomicBool::new(false));
    let worker =
      ThreadWorker::<MultiplyTask>::spawn(3, DropTrackerHandler { dropped: Arc::clone(&dropped) }).expect("spawn worker");
    worker.work_on(MultiplyTask { value: 5 }).expect("submit task");
    drop(worker);
    assert!(dropped.load(Ordering::SeqCst));
  }

  #[test]
  fn test_thread_worker_capacity_one_queue_limit() {
    let (sender, receiver) = mpsc::channel();
    let worker = ThreadWorker::spawn(0, ChannelHandler { sender }).expect("spawn worker");
    let started = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));

    worker
      .work_on(BlockingTask { started: Arc::clone(&started), release: Arc::clone(&release) })
      .expect("submit running task");
    let _ = started.wait();

    let queued_started = Arc::new(Barrier::new(2));
    let queued_release = Arc::new(Barrier::new(2));
    worker
      .work_on(BlockingTask { started: Arc::clone(&queued_started), release: Arc::clone(&queued_release) })
      .expect("submit single queued task");

    let overflow = worker.work_on(BlockingTask { started: Arc::new(Barrier::new(1)), release: Arc::new(Barrier::new(1)) });
    assert!(matches!(overflow, Err(mpsc::TrySendError::Full(_))));

    let _ = release.wait();
    assert_eq!(receiver.recv().expect("first task done"), (0, ()));

    let _ = queued_started.wait();
    let _ = queued_release.wait();
    assert_eq!(receiver.recv().expect("second task done"), (0, ()));
  }
}
