#![expect(unsafe_code, reason = "plain pixel stores: atomics cost ~17x on wasm and nothing else ever aliases a written pixel")]

use std::cell::UnsafeCell;
use std::sync::Arc;

use crate::cartesian_space::{Point, Rect, Size};
use crate::palette::Rgb;

const _: () = assert!(usize::BITS >= u32::BITS);

/// A plain `u32` pixel buffer shared by many render workers without any synchronization.
///
/// Soundness is by construction: every writer owns a disjoint `SafeImageView` region (views only ever split or shrink), so no
/// pixel is written by two threads. Readers (frame encoder, canvas) may observe stale pixels but never torn ones, because
/// aligned `u32` stores are single instructions on every supported target.
#[derive(Debug)]
pub struct SafeImage {
  buffer: Box<[UnsafeCell<u32>]>,
  size: Size<u32>,
}

// SAFETY: writes are confined to disjoint views and concurrent readers tolerate stale pixels (see the type docs).
unsafe impl Sync for SafeImage {}

impl SafeImage {
  pub fn new(size: Size<u32>) -> Self {
    assert!(size.width > 0 && size.height > 0, "image dimensions must be non-zero");
    let buffer_size = usize::try_from(size.area()).expect("image area fits in usize");
    let buffer = (0..buffer_size).map(|_| UnsafeCell::new(0)).collect::<Vec<_>>().into_boxed_slice();
    Self { buffer, size }
  }

  #[cfg(not(target_arch = "wasm32"))]
  pub const fn pixel_count(&self) -> usize {
    self.buffer.len()
  }

  #[cfg(not(target_arch = "wasm32"))]
  pub fn pixels(&self) -> impl ExactSizeIterator<Item = u32> + '_ {
    // SAFETY: racing with a writer can only yield a stale or fresh whole `u32`.
    self.buffer.iter().map(|pixel| unsafe { pixel.get().read() })
  }

  pub const fn size(&self) -> Size<u32> {
    self.size
  }

  /// Address of the first pixel; the browser reads pixels in place from shared wasm memory.
  pub const fn as_ptr(&self) -> *const u32 {
    UnsafeCell::raw_get(self.buffer.as_ptr()).cast_const()
  }

  pub fn as_view(self: &Arc<Self>) -> SafeImageView {
    let bounds = Rect::new(Point::new(0, 0), self.size);
    SafeImageView { image: Arc::clone(self), start_offset: 0, stride: self.size.width as usize, bounds }
  }
}

/// A view into a rectangular sub-region of a `SafeImage`.
///
/// Designed to be split into strictly disjoint sub-views so multiple worker threads can write in parallel without locks.
#[derive(Clone, Debug)]
pub struct SafeImageView {
  image: Arc<SafeImage>,
  start_offset: usize,
  stride: usize,
  bounds: Rect<u32>,
}

impl SafeImageView {
  pub const fn bounds(&self) -> Rect<u32> {
    self.bounds
  }

  /// The whole image this view is a window into.
  pub const fn image(&self) -> &Arc<SafeImage> {
    &self.image
  }

  pub fn set_pixel(&self, point: Point<u32>, color: Rgb) {
    debug_assert!(point.x < self.bounds.size.width && point.y < self.bounds.size.height, "pixel out of view bounds");
    let index = self.start_offset + (point.y as usize) * self.stride + (point.x as usize);
    // SAFETY: callers pass in-view points by construction (checked in debug), and views never overlap.
    unsafe { self.image.buffer[index].get().write(color.to_u32()) };
  }

  /// Fills a rectangular region (in view-local coordinates) with the specified color, clipped to the view bounds.
  pub fn fill_rect(&self, rect: Rect<u32>, color: Rgb) {
    let Rect { origin: Point { x, y }, size: Size { width, height } } = rect;

    let width = width.min(self.bounds.size.width.saturating_sub(x)) as usize;
    let height = height.min(self.bounds.size.height.saturating_sub(y)) as usize;
    if width == 0 || height == 0 {
      return;
    }
    let color_val = color.to_u32();

    let mut offset = self.start_offset + (y as usize) * self.stride + (x as usize);
    for _ in 0..height {
      let row = &self.image.buffer[offset..offset + width];
      // SAFETY: `UnsafeCell<u32>` is `repr(transparent)`, and this row lies inside the view, which no other thread writes.
      unsafe { std::slice::from_raw_parts_mut(UnsafeCell::raw_get(row.as_ptr()), width).fill(color_val) };
      offset += self.stride;
    }
  }

  pub const fn is_landscape(&self) -> bool {
    self.bounds.size.width >= self.bounds.size.height
  }

  pub fn split_longest_axis(self) -> (Self, Self) {
    if self.is_landscape() { self.split_vertically() } else { self.split_horizontally() }
  }

  pub fn split_horizontally(self) -> (Self, Self) {
    let Size { width, height } = self.bounds.size;
    assert!(height >= 2, "cannot split view with height < 2 horizontally");
    let h1 = height.div_ceil(2);
    let h2 = height - h1;
    let top = self.clone().into_sub_image(Rect::new(Point::new(0, 0), Size::new(width, h1)));
    let bottom = self.into_sub_image(Rect::new(Point::new(0, h1), Size::new(width, h2)));
    (top, bottom)
  }

  pub fn split_vertically(self) -> (Self, Self) {
    let Size { width, height } = self.bounds.size;
    assert!(width >= 2, "cannot split view with width < 2 vertically");
    let w1 = width.div_ceil(2);
    let w2 = width - w1;
    let left = self.clone().into_sub_image(Rect::new(Point::new(0, 0), Size::new(w1, height)));
    let right = self.into_sub_image(Rect::new(Point::new(w1, 0), Size::new(w2, height)));
    (left, right)
  }

  pub fn discard_top_rows(self, n: u32) -> Self {
    let Size { width, height } = self.bounds.size;
    assert!(n < height, "cannot discard all rows from view");
    let new_height = height - n;
    self.into_sub_image(Rect::new(Point::new(0, n), Size::new(width, new_height)))
  }

  pub fn discard_left_columns(self, n: u32) -> Self {
    let Size { width, height } = self.bounds.size;
    assert!(n < width, "cannot discard all columns from view");
    let new_width = width - n;
    self.into_sub_image(Rect::new(Point::new(n, 0), Size::new(new_width, height)))
  }

  pub fn crop(self, rect: Rect<u32>) -> Self {
    assert!(
      rect.size.width > 0
        && rect.size.height > 0
        && rect.origin.x.saturating_add(rect.size.width) <= self.bounds.size.width
        && rect.origin.y.saturating_add(rect.size.height) <= self.bounds.size.height,
      "crop rect must be non-empty and within view bounds"
    );
    self.into_sub_image(rect)
  }

  fn into_sub_image(self, rect: Rect<u32>) -> Self {
    let offset = (rect.origin.y as usize) * self.stride + (rect.origin.x as usize);
    let origin = Point::new(self.bounds.origin.x + rect.origin.x, self.bounds.origin.y + rect.origin.y);
    Self {
      image: self.image,
      start_offset: self.start_offset + offset,
      stride: self.stride,
      bounds: Rect::new(origin, rect.size),
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const RED: Rgb = Rgb::new(255, 0, 0);
  const GREEN: Rgb = Rgb::new(0, 255, 0);
  const BLUE: Rgb = Rgb::new(0, 0, 255);
  const WHITE: Rgb = Rgb::new(255, 255, 255);

  fn image_buffer<const W: usize, const H: usize>(grid: [[u32; W]; H]) -> Vec<u32> {
    grid.into_iter().flatten().collect()
  }

  fn snapshot(image: &SafeImage) -> Vec<u32> {
    image.pixels().collect()
  }

  #[test]
  #[should_panic(expected = "image dimensions must be non-zero")]
  fn test_zero_dimension_panics() {
    let _ = SafeImage::new(Size::new(0, 4));
  }

  #[test]
  fn test_split() {
    let size = Size::new(9, 7);
    let image = Arc::new(SafeImage::new(size));
    assert_eq!(image.pixel_count(), 63);
    let view = image.as_view();

    assert!(view.is_landscape());
    let (left, right) = view.split_vertically();

    assert_eq!(left.bounds(), Rect::new(Point::new(0, 0), Size::new(5, 7)));
    assert_eq!(right.bounds(), Rect::new(Point::new(5, 0), Size::new(4, 7)));

    assert!(!right.is_landscape());
    let (top_right, bottom_right) = right.split_horizontally();

    assert_eq!(top_right.bounds(), Rect::new(Point::new(5, 0), Size::new(4, 4)));
    assert_eq!(bottom_right.bounds(), Rect::new(Point::new(5, 4), Size::new(4, 3)));
  }

  #[test]
  fn test_set_pixel() {
    let image = Arc::new(SafeImage::new(Size::new(4, 4)));
    let view = image.as_view();

    let (left, right) = view.split_vertically();
    let (top_left, bottom_left) = left.split_horizontally();
    let (top_right, bottom_right) = right.split_horizontally();

    top_left.set_pixel(Point::new(0, 0), RED);
    top_left.set_pixel(Point::new(1, 1), RED);
    top_right.set_pixel(Point::new(1, 0), GREEN);
    top_right.set_pixel(Point::new(0, 1), GREEN);
    bottom_left.set_pixel(Point::new(0, 0), BLUE);
    bottom_left.set_pixel(Point::new(1, 1), BLUE);
    bottom_right.set_pixel(Point::new(1, 0), WHITE);
    bottom_right.set_pixel(Point::new(0, 1), WHITE);

    let expected = image_buffer([
      [RED.to_u32(), 0, 0, GREEN.to_u32()],
      [0, RED.to_u32(), GREEN.to_u32(), 0],
      [BLUE.to_u32(), 0, 0, WHITE.to_u32()],
      [0, BLUE.to_u32(), WHITE.to_u32(), 0],
    ]);

    assert_eq!(snapshot(&image), expected);
  }

  #[test]
  fn test_fill_rect_and_out_of_bounds_clipping() {
    let image = Arc::new(SafeImage::new(Size::new(5, 5)));
    let view = image.as_view();

    view.fill_rect(Rect::new(Point::new(1, 1), Size::new(4, 4)), RED);
    view.fill_rect(Rect::new(Point::new(2, 2), Size::new(2, 2)), BLUE);
    view.fill_rect(Rect::new(Point::new(10, 10), Size::new(4, 4)), GREEN);

    let expected = image_buffer([
      [0, 0, 0, 0, 0],
      [0, RED.to_u32(), RED.to_u32(), RED.to_u32(), RED.to_u32()],
      [0, RED.to_u32(), BLUE.to_u32(), BLUE.to_u32(), RED.to_u32()],
      [0, RED.to_u32(), BLUE.to_u32(), BLUE.to_u32(), RED.to_u32()],
      [0, RED.to_u32(), RED.to_u32(), RED.to_u32(), RED.to_u32()],
    ]);

    assert_eq!(snapshot(&image), expected);
  }

  #[test]
  fn test_discard() {
    let image = Arc::new(SafeImage::new(Size::new(4, 4)));
    let view = image.as_view();

    let bottom = view.discard_top_rows(1);
    assert_eq!(bottom.bounds(), Rect::new(Point::new(0, 1), Size::new(4, 3)));

    let right = bottom.discard_left_columns(2);
    assert_eq!(right.bounds(), Rect::new(Point::new(2, 1), Size::new(2, 3)));
    right.set_pixel(Point::new(0, 0), RED);
    assert_eq!(snapshot(&image)[6], RED.to_u32());

    let cropped = right.crop(Rect::new(Point::new(1, 1), Size::new(1, 2)));
    assert_eq!(cropped.bounds(), Rect::new(Point::new(3, 2), Size::new(1, 2)));
    cropped.set_pixel(Point::new(0, 1), BLUE);
    assert_eq!(snapshot(&image)[15], BLUE.to_u32());
  }

  #[test]
  #[should_panic(expected = "crop rect must be non-empty and within view bounds")]
  fn test_crop_out_of_bounds_panics() {
    let image = Arc::new(SafeImage::new(Size::new(4, 4)));
    let _ = image.as_view().crop(Rect::new(Point::new(2, 2), Size::new(3, 2)));
  }

  #[test]
  fn test_recursive_partition_is_disjoint_and_exhaustive() {
    for size in [Size::new(17, 13), Size::new(65, 3)] {
      for target_tiles in [1_usize, 3, 7, 16] {
        let image = Arc::new(SafeImage::new(size));
        let mut views = vec![image.as_view()];
        while views.len() < target_tiles {
          let (index, _) =
            views.iter().enumerate().max_by_key(|(_, view)| view.bounds().size.area()).expect("non-empty views");
          if views[index].bounds().size.area() <= 1 {
            break;
          }
          let view = views.remove(index);
          let (first, second) = view.split_longest_axis();
          views.push(first);
          views.push(second);
        }

        let total_area: u64 = views.iter().map(|view| view.bounds().size.area()).sum();
        assert_eq!(total_area, size.area());

        for (tile_index, view) in views.iter().enumerate() {
          let marker = Rgb::new(u8::try_from(tile_index + 1).expect("tile marker fits in u8"), 0, 0);
          for y in 0..view.bounds().size.height {
            for x in 0..view.bounds().size.width {
              let global_index = view.start_offset + (y as usize) * view.stride + (x as usize);
              assert_eq!(image.pixels().nth(global_index), Some(0));
              view.set_pixel(Point::new(x, y), marker);
            }
          }
        }

        assert!(image.pixels().all(|pixel| pixel != 0));
      }
    }
  }
}
