//! An `f64` mantissa with an `i32` exponent, so pixel scales can shrink far past `f64`'s `1e-308` floor.

/// `mantissa * 2^exponent` with the mantissa kept in `[1, 2)` (or exactly zero).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FloatExp {
  mantissa: f64,
  exponent: i32,
}

impl FloatExp {
  pub const ZERO: Self = Self { mantissa: 0.0, exponent: 0 };

  pub fn from_f64(value: f64) -> Self {
    Self::normalized(value, 0)
  }

  /// `mantissa * 2^exponent`, renormalized.
  #[cfg(test)]
  pub fn new(mantissa: f64, exponent: i32) -> Self {
    Self::normalized(mantissa, exponent)
  }

  pub const fn mantissa(self) -> f64 {
    self.mantissa
  }

  pub const fn exponent(self) -> i32 {
    self.exponent
  }

  pub fn mul_f64(self, factor: f64) -> Self {
    Self::normalized(self.mantissa * factor, self.exponent)
  }

  /// Saturates to zero or infinity outside the `f64` range.
  pub fn to_f64(self) -> f64 {
    scale_by_power_of_two(self.mantissa, self.exponent)
  }

  fn normalized(mantissa: f64, exponent: i32) -> Self {
    assert!(mantissa.is_finite(), "float_exp mantissa must be finite");
    if mantissa == 0.0 {
      return Self::ZERO;
    }
    let bits = mantissa.to_bits();
    let biased = i32::try_from((bits >> 52) & 0x7ff).expect("11-bit exponent fits");
    if biased == 0 {
      return Self::normalized(mantissa * 2.0_f64.powi(54), exponent - 54);
    }
    let unit = f64::from_bits((bits & !(0x7ff << 52)) | (1023 << 52));
    Self { mantissa: unit, exponent: exponent + biased - 1023 }
  }
}

/// `value * 2^exponent`, stepping so intermediate powers never overflow.
pub fn scale_by_power_of_two(value: f64, exponent: i32) -> f64 {
  let mut result = value;
  let mut remaining = exponent;
  while remaining != 0 && result != 0.0 && result.is_finite() {
    let step = remaining.clamp(-1000, 1000);
    result *= 2.0_f64.powi(step);
    remaining -= step;
  }
  result
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn test_normalizes_into_unit_mantissa_and_round_trips() {
    for value in [1.0, 0.75, -3.5, 1e-300, 6.02e23, 5e-324] {
      let split = FloatExp::from_f64(value);
      assert!((1.0..2.0).contains(&split.mantissa().abs()), "{value}");
      assert_eq!(split.to_f64(), value);
    }
    assert_eq!(FloatExp::from_f64(0.0), FloatExp::ZERO);
  }

  #[test]
  fn test_exponent_range_extends_past_f64() {
    let tiny = FloatExp::new(1.0, -5_000);
    assert_eq!(tiny.exponent(), -5_000);
    assert_eq!(tiny.to_f64(), 0.0);
    assert_eq!(tiny.mul_f64(2.0).exponent(), -4_999);
    assert_eq!(FloatExp::new(1.0, 5_000).to_f64(), f64::INFINITY);
  }

  #[test]
  fn test_mul_f64_renormalizes() {
    let scaled = FloatExp::from_f64(1.5).mul_f64(0.25);
    assert_eq!((scaled.mantissa(), scaled.exponent()), (1.5, -2));
  }

  #[test]
  fn test_scale_by_power_of_two_handles_large_steps() {
    assert_eq!(scale_by_power_of_two(1.0, -1_074), 5e-324);
    assert_eq!(scale_by_power_of_two(1.0, -2_000), 0.0);
    assert_eq!(scale_by_power_of_two(3.0, 2), 12.0);
  }
}
