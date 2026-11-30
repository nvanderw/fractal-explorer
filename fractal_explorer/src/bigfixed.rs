//! Arbitrary-precision fixed-point numbers for viewport centers and reference orbits at zoom depths beyond `f64`.

use std::cmp::Ordering;

use crate::float_exp::FloatExp;

/// A signed fixed-point number: `limbs[0]` is the least significant 64 fractional bits and the last limb is the integer part.
///
/// Zero is always non-negative, so derived equality is canonical.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BigFixed {
  negative: bool,
  limbs: Vec<u64>,
}

impl BigFixed {
  /// Fractional limbs needed to resolve steps of `2^-exponent_bits` with 128 bits of headroom.
  pub fn fraction_limbs_for(exponent_bits: u32) -> usize {
    (exponent_bits as usize + 128).div_ceil(64).max(2)
  }

  pub fn zero(fraction_limbs: usize) -> Self {
    Self { negative: false, limbs: vec![0; fraction_limbs + 1] }
  }

  /// Exactly `value * 2^exponent`, rounded toward zero if it needs more fractional bits than `fraction_limbs`.
  pub fn from_scaled(value: f64, exponent: i64, fraction_limbs: usize) -> Self {
    let mut result = Self::zero(fraction_limbs);
    if value == 0.0 {
      return result;
    }
    let bits = value.abs().to_bits();
    let biased = i64::try_from((bits >> 52) & 0x7ff).expect("11-bit exponent fits");
    let fraction = bits & ((1 << 52) - 1);
    let (mantissa, power) = if biased == 0 { (fraction, -1074) } else { (fraction | (1 << 52), biased - 1075) };
    let shift = power + exponent + 64 * i64::try_from(fraction_limbs).expect("limb count fits");
    result.negative = value < 0.0;
    result.deposit(mantissa, shift);
    result.normalize_sign();
    result
  }

  pub fn from_f64(value: f64, fraction_limbs: usize) -> Self {
    Self::from_scaled(value, 0, fraction_limbs)
  }

  pub const fn fraction_limbs(&self) -> usize {
    self.limbs.len() - 1
  }

  /// Widens (never narrows) so that at least `fraction_limbs` fractional limbs are kept.
  pub fn ensure_precision(&mut self, fraction_limbs: usize) {
    let missing = fraction_limbs.saturating_sub(self.fraction_limbs());
    if missing > 0 {
      let _ = self.limbs.splice(0..0, std::iter::repeat_n(0, missing));
    }
  }

  pub fn is_zero(&self) -> bool {
    self.limbs.iter().all(|&limb| limb == 0)
  }

  #[expect(clippy::cast_precision_loss, reason = "each limb is deliberately rounded to the nearest f64")]
  pub fn to_f64(&self) -> f64 {
    let integer_index = i32::try_from(self.fraction_limbs()).expect("limb count fits");
    let magnitude = self
      .limbs
      .iter()
      .enumerate()
      .rev()
      .map(|(index, &limb)| {
        (limb as f64) * 2.0_f64.powi(64 * (i32::try_from(index).expect("limb index fits") - integer_index))
      })
      .sum::<f64>();
    if self.negative { -magnitude } else { magnitude }
  }

  pub fn add_scaled(&mut self, value: f64, exponent: i64) {
    let term = Self::from_scaled(value, exponent, self.fraction_limbs());
    *self = self.add(&term);
  }

  pub fn add_float_exp(&mut self, value: FloatExp) {
    self.add_scaled(value.mantissa(), i64::from(value.exponent()));
  }

  pub fn add(&self, other: &Self) -> Self {
    if self.limbs.len() == other.limbs.len() {
      return Self::add_aligned(self, other);
    }
    let (a, b) = Self::aligned(self, other);
    Self::add_aligned(&a, &b)
  }

  /// Sum of two numbers that already have the same precision (the hot case inside every reference orbit).
  fn add_aligned(a: &Self, b: &Self) -> Self {
    if a.negative == b.negative {
      return Self { negative: a.negative, limbs: add_magnitudes(&a.limbs, &b.limbs) }.normalized();
    }
    match compare_magnitudes(&a.limbs, &b.limbs) {
      Ordering::Equal => Self::zero(a.fraction_limbs()),
      Ordering::Greater => Self { negative: a.negative, limbs: subtract_magnitudes(&a.limbs, &b.limbs) }.normalized(),
      Ordering::Less => Self { negative: b.negative, limbs: subtract_magnitudes(&b.limbs, &a.limbs) }.normalized(),
    }
  }

  pub fn sub(&self, other: &Self) -> Self {
    self.add(&other.negated())
  }

  pub fn negated(&self) -> Self {
    Self { negative: !self.negative, limbs: self.limbs.clone() }.normalized()
  }

  /// Product truncated toward zero at the finer of the two precisions.
  pub fn mul(&self, other: &Self) -> Self {
    let fraction = self.fraction_limbs().max(other.fraction_limbs());
    let dropped = self.fraction_limbs() + other.fraction_limbs() - fraction;
    let mut product = vec![0_u64; self.limbs.len() + other.limbs.len()];
    for (i, &a) in self.limbs.iter().enumerate() {
      let mut carry = 0_u128;
      for (j, &b) in other.limbs.iter().enumerate() {
        let cell = u128::from(product[i + j]) + u128::from(a) * u128::from(b) + carry;
        let (low, high) = split_limbs(cell);
        product[i + j] = low;
        carry = u128::from(high);
      }
      product[i + other.limbs.len()] = split_limbs(carry).0;
    }
    let limbs = product[dropped..=dropped + fraction].to_vec();
    Self { negative: self.negative != other.negative, limbs }.normalized()
  }

  /// `self * self`, the hot operation of every reference orbit.
  pub fn square(&self) -> Self {
    self.mul(self)
  }

  fn normalized(mut self) -> Self {
    self.normalize_sign();
    self
  }

  fn normalize_sign(&mut self) {
    if self.is_zero() {
      self.negative = false;
    }
  }

  /// Adds `mantissa << shift` into the magnitude, dropping bits that fall below the least significant limb.
  fn deposit(&mut self, mantissa: u64, shift: i64) {
    let mut wide = u128::from(mantissa);
    let mut shift = shift;
    if shift < 0 {
      let dropped = u32::try_from(-shift).unwrap_or(u32::MAX);
      wide = wide.checked_shr(dropped).unwrap_or(0);
      shift = 0;
    }
    let (limb, bit) =
      (usize::try_from(shift / 64).expect("shift is non-negative"), u32::try_from(shift % 64).expect("below 64"));
    let wide = wide << bit;
    let (low, high) = split_limbs(wide);
    for (offset, part) in [(0, low), (1, high)] {
      if let Some(slot) = self.limbs.get_mut(limb + offset) {
        *slot = part;
      }
    }
  }

  fn aligned(a: &Self, b: &Self) -> (Self, Self) {
    let fraction = a.fraction_limbs().max(b.fraction_limbs());
    let (mut a, mut b) = (a.clone(), b.clone());
    a.ensure_precision(fraction);
    b.ensure_precision(fraction);
    (a, b)
  }
}

/// Splits a 128-bit value into its low and high 64-bit limbs.
#[expect(clippy::cast_possible_truncation, reason = "the low limb is the value modulo 2^64 by construction")]
const fn split_limbs(value: u128) -> (u64, u64) {
  (value as u64, (value >> 64) as u64)
}

fn compare_magnitudes(a: &[u64], b: &[u64]) -> Ordering {
  a.iter().rev().zip(b.iter().rev()).map(|(x, y)| x.cmp(y)).find(|order| order.is_ne()).unwrap_or(Ordering::Equal)
}

fn add_magnitudes(a: &[u64], b: &[u64]) -> Vec<u64> {
  let mut carry = false;
  a.iter()
    .zip(b)
    .map(|(&x, &y)| {
      let (sum, first) = x.overflowing_add(y);
      let (sum, second) = sum.overflowing_add(u64::from(carry));
      carry = first || second;
      sum
    })
    .collect()
}

/// `a - b` for `a >= b`.
fn subtract_magnitudes(a: &[u64], b: &[u64]) -> Vec<u64> {
  let mut borrow = false;
  a.iter()
    .zip(b)
    .map(|(&x, &y)| {
      let (difference, first) = x.overflowing_sub(y);
      let (difference, second) = difference.overflowing_sub(u64::from(borrow));
      borrow = first || second;
      difference
    })
    .collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  fn big(value: f64) -> BigFixed {
    BigFixed::from_f64(value, 4)
  }

  #[test]
  fn test_f64_round_trips_exactly_including_negative_and_tiny_values() {
    for value in [0.0, 1.0, -1.5, 0.1, -0.743_643_887_037_151, 1e-30, -3.5e-45, 123_456.789] {
      assert_eq!(big(value).to_f64(), value);
    }
    assert!(big(0.0).is_zero());
    assert_eq!(big(-0.0), big(0.0));
  }

  #[test]
  fn test_scaled_construction_places_bits_below_f64_range() {
    let tiny = BigFixed::from_scaled(1.0, -200, 5);
    assert!(!tiny.is_zero());
    assert_eq!(tiny.to_f64(), 2.0_f64.powi(-200));
    assert!(BigFixed::from_scaled(1.0, -300, 3).is_zero(), "bits below the fraction are dropped");
  }

  #[test]
  fn test_add_and_sub_are_exact_and_cancel_to_canonical_zero() {
    let a = big(0.1);
    let b = big(0.2);
    assert_eq!(a.add(&b).sub(&b), a);
    assert_eq!(a.sub(&a), BigFixed::zero(4));
    assert_eq!(big(1.0).add(&big(-3.0)).to_f64(), -2.0);
    assert_eq!(big(-1.0).add(&big(-2.5)).to_f64(), -3.5);
  }

  #[test]
  fn test_addition_keeps_a_tiny_offset_that_f64_would_lose() {
    let mut center = BigFixed::from_f64(0.25, 6);
    center.add_scaled(1.0, -300);
    let difference = center.sub(&BigFixed::from_f64(0.25, 6));
    assert!(!difference.is_zero());
    assert_eq!(center.to_f64(), 0.25);
    assert_eq!(difference, BigFixed::from_scaled(1.0, -300, 6));
  }

  #[test]
  fn test_multiplication_matches_f64_for_values_f64_can_hold_exactly() {
    for (a, b) in [(1.5, 2.0), (-0.75, 0.5), (0.3, 0.7), (-1.25, -1.25), (3.0, 0.0)] {
      let product = big(a).mul(&big(b));
      assert!((-a).mul_add(b, product.to_f64()).abs() < 1e-15, "{a} * {b}");
    }
    assert_eq!(big(-2.0).square().to_f64(), 4.0);
  }

  #[test]
  fn test_multiplication_carries_across_limbs_beyond_f64_precision() {
    let epsilon = BigFixed::from_scaled(1.0, -100, 4);
    let one_plus = BigFixed::from_f64(1.0, 4).add(&epsilon);
    let squared = one_plus.square();
    let expected =
      BigFixed::from_f64(1.0, 4).add(&BigFixed::from_scaled(1.0, -99, 4)).add(&BigFixed::from_scaled(1.0, -200, 4));
    assert_eq!(squared, expected);
  }

  #[test]
  fn test_ensure_precision_only_widens() {
    let mut value = big(0.5);
    value.ensure_precision(8);
    assert_eq!(value.fraction_limbs(), 8);
    value.ensure_precision(2);
    assert_eq!(value.fraction_limbs(), 8);
    assert_eq!(value.to_f64(), 0.5);
  }

  #[test]
  fn test_fraction_limbs_grow_with_depth() {
    assert_eq!(BigFixed::fraction_limbs_for(0), 2);
    assert!(BigFixed::fraction_limbs_for(1_000) > BigFixed::fraction_limbs_for(100));
  }
}
