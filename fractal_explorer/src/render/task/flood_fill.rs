use std::collections::VecDeque;

#[cfg(test)]
use super::super::pass::PASSES;
use super::super::pass::PassMask;
use super::grid::{GridState, count_grid_remaining_samples, slice_grid, split_active_grid};
use super::sampler::{Interrupt, PassSampler, StepOutcome, TaskContext};
use crate::cartesian_space::{Point, Rect, Size};
use crate::safe_image::SafeImageView;

const CLOCKWISE_OFFSETS: [(i32, i32); 8] = [(0, -1), (1, -1), (1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1)];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FloodFillOrder {
  BreadthFirst,
  DepthFirst,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CellStatus {
  Enqueued,
  Escaped,
  Trapped,
  Unvisited,
}

#[derive(Debug)]
struct FloodFillState {
  grid_size: Size<u32>,
  order: FloodFillOrder,
  status: Vec<CellStatus>,
  frontier: VecDeque<Point<u32>>,
}

impl FloodFillState {
  fn new(grid_size: Size<u32>, order: FloodFillOrder) -> Self {
    let cell_count = usize::try_from(grid_size.area()).expect("grid area fits in usize");
    let perimeter_capacity = (grid_size.width as usize + grid_size.height as usize) * 2;
    let mut state = Self {
      grid_size,
      order,
      status: vec![CellStatus::Unvisited; cell_count],
      frontier: VecDeque::with_capacity(perimeter_capacity),
    };
    state.enqueue_perimeter();
    state
  }

  const fn cell_index(&self, x: u32, y: u32) -> usize {
    (y as usize) * (self.grid_size.width as usize) + (x as usize)
  }

  fn enqueue(&mut self, x: u32, y: u32) {
    let idx = self.cell_index(x, y);
    if self.status[idx] == CellStatus::Unvisited {
      self.status[idx] = CellStatus::Enqueued;
      self.frontier.push_back(Point::new(x, y));
    }
  }

  fn enqueue_perimeter(&mut self) {
    match self.order {
      FloodFillOrder::BreadthFirst => self.enqueue_perimeter_clockwise(),
      FloodFillOrder::DepthFirst => self.enqueue_perimeter_opposite_edges(),
    }
  }

  fn enqueue_perimeter_clockwise(&mut self) {
    let Size { width, height } = self.grid_size;
    for x in 0..width {
      self.enqueue(x, 0);
    }
    for y in 1..height {
      self.enqueue(width - 1, y);
    }
    if height > 1 {
      for x in (0..width - 1).rev() {
        self.enqueue(x, height - 1);
      }
    }
    if width > 1 {
      for y in (1..height - 1).rev() {
        self.enqueue(0, y);
      }
    }
  }

  fn enqueue_perimeter_opposite_edges(&mut self) {
    let Size { width, height } = self.grid_size;
    for x in 0..width {
      self.enqueue(x, 0);
      self.enqueue(x, height - 1);
    }
    for y in 1..height.saturating_sub(1) {
      self.enqueue(0, y);
      self.enqueue(width - 1, y);
    }
  }

  fn pop_next(&mut self) -> Option<Point<u32>> {
    match self.order {
      FloodFillOrder::BreadthFirst => self.frontier.pop_front(),
      FloodFillOrder::DepthFirst => self.frontier.pop_back(),
    }
  }

  fn restore_interrupted(&mut self, cell: Point<u32>) {
    match self.order {
      FloodFillOrder::BreadthFirst => self.frontier.push_front(cell),
      FloodFillOrder::DepthFirst => self.frontier.push_back(cell),
    }
  }

  fn mark_evaluated(&mut self, cell: Point<u32>, escaped: bool) {
    let idx = self.cell_index(cell.x, cell.y);
    self.status[idx] = if escaped { CellStatus::Escaped } else { CellStatus::Trapped };

    if !escaped {
      return;
    }

    match self.order {
      FloodFillOrder::BreadthFirst => self.enqueue_neighbors_clockwise(cell),
      FloodFillOrder::DepthFirst => self.enqueue_neighbors_row_major(cell),
    }
  }

  fn enqueue_neighbors_clockwise(&mut self, Point { x, y }: Point<u32>) {
    let Size { width, height } = self.grid_size;
    if x > 0 && x + 1 < width && y > 0 && y + 1 < height {
      self.enqueue(x, y - 1);
      self.enqueue(x + 1, y - 1);
      self.enqueue(x + 1, y);
      self.enqueue(x + 1, y + 1);
      self.enqueue(x, y + 1);
      self.enqueue(x - 1, y + 1);
      self.enqueue(x - 1, y);
      self.enqueue(x - 1, y - 1);
      return;
    }

    for (dx, dy) in CLOCKWISE_OFFSETS {
      if let Some(nx) = x.checked_add_signed(dx)
        && let Some(ny) = y.checked_add_signed(dy)
        && nx < width
        && ny < height
      {
        self.enqueue(nx, ny);
      }
    }
  }

  fn enqueue_neighbors_row_major(&mut self, Point { x, y }: Point<u32>) {
    let Size { width, height } = self.grid_size;
    if x > 0 && x + 1 < width && y > 0 && y + 1 < height {
      self.enqueue(x - 1, y - 1);
      self.enqueue(x, y - 1);
      self.enqueue(x + 1, y - 1);
      self.enqueue(x - 1, y);
      self.enqueue(x + 1, y);
      self.enqueue(x - 1, y + 1);
      self.enqueue(x, y + 1);
      self.enqueue(x + 1, y + 1);
      return;
    }

    let min_x = x.saturating_sub(1);
    let max_x = (x + 1).min(width - 1);
    let min_y = y.saturating_sub(1);
    let max_y = (y + 1).min(height - 1);
    for ny in min_y..=max_y {
      for nx in min_x..=max_x {
        self.enqueue(nx, ny);
      }
    }
  }

  fn fill_unvisited_as_trapped(&self, sampler: &PassSampler<'_>) {
    let mut skipped_cells = 0_u64;
    let mut idx = 0_usize;
    for gy in 0..self.grid_size.height {
      for gx in 0..self.grid_size.width {
        if self.status[idx] == CellStatus::Unvisited {
          sampler.fill_trapped_cell(Point::new(gx, gy));
          skipped_cells += 1;
        }
        idx += 1;
      }
    }
    sampler.record_skipped_cells(skipped_cells);
  }
}

impl GridState for FloodFillState {
  fn grid_size(&self) -> Size<u32> {
    self.grid_size
  }

  fn pending_cells(&self) -> u64 {
    let pending = self.status.iter().filter(|&&status| matches!(status, CellStatus::Unvisited | CellStatus::Enqueued)).count();
    u64::try_from(pending).expect("cell count fits in u64")
  }

  fn active_bounds(&self) -> Rect<u32> {
    let (mut min_x, mut min_y) = (u32::MAX, u32::MAX);
    let (mut max_x, mut max_y) = (0_u32, 0_u32);
    let mut found = false;
    let mut idx = 0_usize;

    for gy in 0..self.grid_size.height {
      for gx in 0..self.grid_size.width {
        if matches!(self.status[idx], CellStatus::Unvisited | CellStatus::Enqueued) {
          min_x = min_x.min(gx);
          min_y = min_y.min(gy);
          max_x = max_x.max(gx);
          max_y = max_y.max(gy);
          found = true;
        }
        idx += 1;
      }
    }

    assert!(found, "interrupted flood-fill state must have pending cells");
    Rect::new(Point::new(min_x, min_y), Size::new(max_x - min_x + 1, max_y - min_y + 1))
  }

  fn slice(&self, sub_rect: Rect<u32>) -> Self {
    let Rect { origin: Point { x: ox, y: oy }, size } = sub_rect;
    let status = slice_grid(&self.status, self.grid_size.width, sub_rect);

    let end_x = ox + size.width;
    let end_y = oy + size.height;
    let frontier = self
      .frontier
      .iter()
      .copied()
      .filter(|p| p.x >= ox && p.x < end_x && p.y >= oy && p.y < end_y)
      .map(|p| Point::new(p.x - ox, p.y - oy))
      .collect();

    let mut sliced = Self { grid_size: size, order: self.order, status, frontier };
    sliced.enqueue_perimeter();
    sliced
  }
}

#[derive(Debug)]
pub struct FloodFillWork {
  image: SafeImageView,
  order: FloodFillOrder,
  pass_index: usize,
  state: Option<Box<FloodFillState>>,
}

impl FloodFillWork {
  pub const fn new(image: SafeImageView, order: FloodFillOrder, pass_index: usize) -> Self {
    Self { image, order, pass_index, state: None }
  }

  #[cfg(test)]
  pub fn new_seeded_for_test(
    image: SafeImageView,
    order: FloodFillOrder,
    pass_index: usize,
    ctx: TaskContext<'_>,
    steps: usize,
  ) -> Self {
    let size = image.bounds().size;
    let pass = PASSES[pass_index];
    let mut state = FloodFillState::new(pass.grid_size(size), order);
    let sampler = PassSampler::new(ctx, &image, pass);
    for _ in 0..steps {
      let cell = state.pop_next().expect("non-empty frontier");
      let escaped = sampler.evaluate_grid_cell(cell).expect("no interrupt");
      state.mark_evaluated(cell, escaped);
    }
    Self { image, order, pass_index, state: Some(Box::new(state)) }
  }

  pub const fn image(&self) -> &SafeImageView {
    &self.image
  }

  pub const fn pass_index(&self) -> usize {
    self.pass_index
  }

  pub fn count_remaining_samples(&self, passes: PassMask) -> u64 {
    count_grid_remaining_samples(self.image.bounds().size, self.pass_index, passes, self.state.as_deref())
  }

  pub fn run(mut self, ctx: TaskContext<'_>) -> StepOutcome<Self> {
    let size = self.image.bounds().size;
    let order = self.order;
    let passes = ctx.config.passes;

    for (pass_index, pass) in passes.iter_from(self.pass_index) {
      let grid_size = pass.grid_size(size);
      let mut state = self.state.take().map_or_else(|| FloodFillState::new(grid_size, order), |boxed| *boxed);
      let sampler = PassSampler::new(ctx, &self.image, pass);

      while let Some(cell) = state.pop_next() {
        match sampler.evaluate_grid_cell(cell) {
          Ok(escaped) => state.mark_evaluated(cell, escaped),
          Err(Interrupt::Cancel) => return StepOutcome::Cancelled,
          Err(Interrupt::Split) => {
            state.restore_interrupted(cell);
            let (left, right) = Self::split_active(self.image, order, pass_index, passes, state);
            return StepOutcome::Split { left, right };
          }
        }
      }

      state.fill_unvisited_as_trapped(&sampler);
    }

    StepOutcome::Complete
  }

  fn split_active(
    image: SafeImageView,
    order: FloodFillOrder,
    pass_index: usize,
    passes: PassMask,
    state: FloodFillState,
  ) -> (Self, Option<Self>) {
    let ((first_image, first_state), second) = split_active_grid(image, pass_index, passes, state);
    (
      Self { image: first_image, order, pass_index, state: first_state },
      second.map(|(second_image, second_state)| Self { image: second_image, order, pass_index, state: second_state }),
    )
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn test_flood_fill_skips_enclosed_trapped_interior_and_preserves_distinct_orders() {
    let grid_size = Size::new(8, 8);
    let is_escaped = |p: Point<u32>| p.x == 0 || p.x == 7 || p.y == 0 || p.y == 7;

    let mut bfs_state = FloodFillState::new(grid_size, FloodFillOrder::BreadthFirst);
    let mut bfs_visited = Vec::new();
    while let Some(cell) = bfs_state.pop_next() {
      bfs_visited.push(cell);
      bfs_state.mark_evaluated(cell, is_escaped(cell));
    }

    let mut dfs_state = FloodFillState::new(grid_size, FloodFillOrder::DepthFirst);
    let mut dfs_visited = Vec::new();
    while let Some(cell) = dfs_state.pop_next() {
      dfs_visited.push(cell);
      dfs_state.mark_evaluated(cell, is_escaped(cell));
    }

    // Breadth-first starts clockwise at (0, 0) -> (1, 0), whereas depth-first pops (7, 6) from the right edge first.
    assert_eq!(&bfs_visited[..3], &[Point::new(0, 0), Point::new(1, 0), Point::new(2, 0)]);
    assert_eq!(dfs_visited[0], Point::new(7, 6));
    assert_ne!(bfs_visited, dfs_visited);
    assert_eq!(bfs_visited.len(), 48);
    assert_eq!(dfs_visited.len(), 48);
    assert_eq!(bfs_state.pending_cells(), 16);
    assert_eq!(dfs_state.pending_cells(), 16);
  }
}
