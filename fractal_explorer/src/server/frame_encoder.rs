use crate::render::FrameSnapshot;

const FRAME_HEADER_WORDS: usize = 6;
const CURSOR_WORDS: usize = 2;
const SPLIT_WORDS: usize = 4;
const COMPLETED_WORDS: usize = 4;

/// Writes the telemetry prefix of a frame: `[render_id, width, height, cursor_count, split_count, completed_count, cursors...,
/// splits..., completed...]`.
fn write_telemetry(snapshot: &FrameSnapshot, write_u32: &mut impl FnMut(u32)) {
  let size = snapshot.image.size();
  write_u32(snapshot.render_id);
  write_u32(size.width);
  write_u32(size.height);
  write_u32(u32::try_from(snapshot.cursors.len()).expect("cursor count fits in u32"));
  write_u32(u32::try_from(snapshot.splits.len()).expect("split count fits in u32"));
  write_u32(u32::try_from(snapshot.completed.len()).expect("completed count fits in u32"));

  for cursor in &snapshot.cursors {
    write_u32(cursor.x);
    write_u32(cursor.y);
  }

  for split in &snapshot.splits {
    write_u32(split.start().x);
    write_u32(split.start().y);
    write_u32(split.end().x);
    write_u32(split.end().y);
  }

  for rect in &snapshot.completed {
    write_u32(rect.origin.x);
    write_u32(rect.origin.y);
    write_u32(rect.size.width);
    write_u32(rect.size.height);
  }
}

const fn telemetry_word_count(snapshot: &FrameSnapshot) -> usize {
  FRAME_HEADER_WORDS
    + snapshot.cursors.len() * CURSOR_WORDS
    + snapshot.splits.len() * SPLIT_WORDS
    + snapshot.completed.len() * COMPLETED_WORDS
}

/// Encodes a `FrameSnapshot` into a little-endian `u32` word stream: the telemetry prefix followed by all pixels.
#[cfg(not(target_arch = "wasm32"))]
pub fn encode_frame(snapshot: &FrameSnapshot) -> Vec<u8> {
  let total_words = telemetry_word_count(snapshot) + snapshot.image.pixel_count();

  let mut frame_data = vec![0u8; total_words * 4];
  let (chunks, _) = frame_data.as_chunks_mut::<4>();
  let mut writer = chunks.iter_mut();

  write_telemetry(snapshot, &mut |value| {
    *writer.next().expect("frame buffer pre-sized for all words") = value.to_le_bytes();
  });

  for (pixel, dst) in snapshot.image.pixels().zip(writer) {
    *dst = pixel.to_le_bytes();
  }

  frame_data
}

/// Replaces `words` with the telemetry prefix only; the browser reads pixels straight out of shared wasm memory.
#[cfg(any(test, target_arch = "wasm32"))]
pub fn encode_telemetry(snapshot: &FrameSnapshot, words: &mut Vec<u32>) {
  words.clear();
  words.reserve(telemetry_word_count(snapshot));
  write_telemetry(snapshot, &mut |value| words.push(value));
}

#[cfg(test)]
mod tests {
  use std::sync::Arc;

  use super::*;
  use crate::cartesian_space::{Point, Rect, Size};
  use crate::palette::Rgb;
  use crate::render::SplitLine;
  use crate::safe_image::SafeImage;

  #[test]
  fn test_encode_frame_header_and_pixels() {
    let image = Arc::new(SafeImage::new(Size::new(2, 1)));
    let view = image.as_view();
    view.set_pixel(Point::new(0, 0), Rgb::new(10, 20, 30));
    view.set_pixel(Point::new(1, 0), Rgb::new(40, 50, 60));

    let split = SplitLine::between(Rect::new(Point::new(0, 0), Size::new(1, 1)), Rect::new(Point::new(1, 0), Size::new(1, 1)));
    let completed_rect = Rect::new(Point::new(0, 0), Size::new(1, 1));
    let snapshot = FrameSnapshot {
      render_id: 7,
      image,
      cursors: vec![Point::new(1, 0)],
      splits: vec![split],
      completed: vec![completed_rect],
    };

    let mut telemetry = vec![99];
    encode_telemetry(&snapshot, &mut telemetry);
    assert_eq!(telemetry, [7, 2, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1]);

    let bytes = encode_frame(&snapshot);
    let (chunks, remainder) = bytes.as_chunks::<4>();
    assert_eq!(remainder, [0u8; 0]);
    let words: Vec<u32> = chunks.iter().copied().map(u32::from_le_bytes).collect();

    assert_eq!(
      words,
      [7, 2, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, Rgb::new(10, 20, 30).to_u32(), Rgb::new(40, 50, 60).to_u32()]
    );
  }
}
