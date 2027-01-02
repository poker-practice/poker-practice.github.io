//! Four numbers at a time: one WebAssembly vector (simd128). Native builds
//! (the tests) do the same arithmetic on an array.

use std::ops::{Add, Mul, Sub};

pub const LANES: usize = 4;

#[derive(Clone, Copy, Debug)]
#[repr(transparent)]
pub struct F4(imp::V);

#[cfg(target_arch = "wasm32")]
mod imp {
    use core::arch::wasm32::*;

    pub type V = v128;
    pub const ZERO: V = f32x4(0.0, 0.0, 0.0, 0.0);

    #[inline(always)]
    pub fn new(x: [f32; 4]) -> V {
        f32x4(x[0], x[1], x[2], x[3])
    }

    #[inline(always)]
    pub fn lanes(x: V) -> [f32; 4] {
        [f32x4_extract_lane::<0>(x), f32x4_extract_lane::<1>(x), f32x4_extract_lane::<2>(x), f32x4_extract_lane::<3>(x)]
    }

    pub use core::arch::wasm32::{f32x4_add as add, f32x4_div as div, f32x4_mul as mul, f32x4_pmax as max, f32x4_sub as sub, v128_any_true as any};

    /// `yes` where `x` is above 0, else `no`.
    #[inline(always)]
    pub fn where_positive(x: V, yes: V, no: V) -> V {
        v128_bitselect(yes, no, f32x4_gt(x, ZERO))
    }

    #[inline(always)]
    pub fn transpose([a, b, c, d]: [V; 4]) -> [V; 4] {
        let (x, y) = (i32x4_shuffle::<0, 4, 1, 5>(a, b), i32x4_shuffle::<2, 6, 3, 7>(a, b));
        let (z, w) = (i32x4_shuffle::<0, 4, 1, 5>(c, d), i32x4_shuffle::<2, 6, 3, 7>(c, d));
        [i64x2_shuffle::<0, 2>(x, z), i64x2_shuffle::<1, 3>(x, z), i64x2_shuffle::<0, 2>(y, w), i64x2_shuffle::<1, 3>(y, w)]
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    pub type V = [f32; 4];
    pub const ZERO: V = [0.0; 4];

    #[inline(always)]
    pub fn new(x: [f32; 4]) -> V {
        x
    }

    #[inline(always)]
    pub fn lanes(x: V) -> [f32; 4] {
        x
    }

    #[inline(always)]
    fn zip(a: V, b: V, f: impl Fn(f32, f32) -> f32) -> V {
        [f(a[0], b[0]), f(a[1], b[1]), f(a[2], b[2]), f(a[3], b[3])]
    }

    #[inline(always)]
    pub fn add(a: V, b: V) -> V {
        zip(a, b, |a, b| a + b)
    }

    #[inline(always)]
    pub fn sub(a: V, b: V) -> V {
        zip(a, b, |a, b| a - b)
    }

    #[inline(always)]
    pub fn mul(a: V, b: V) -> V {
        zip(a, b, |a, b| a * b)
    }

    #[inline(always)]
    pub fn div(a: V, b: V) -> V {
        zip(a, b, |a, b| a / b)
    }

    #[inline(always)]
    pub fn max(a: V, b: V) -> V {
        zip(a, b, |a, b| if a < b { b } else { a })
    }

    #[inline(always)]
    pub fn any(x: V) -> bool {
        x != ZERO
    }

    /// `yes` where `x` is above 0, else `no`.
    #[inline(always)]
    pub fn where_positive(x: V, yes: V, no: V) -> V {
        std::array::from_fn(|i| if x[i] > 0.0 { yes[i] } else { no[i] })
    }

    #[inline(always)]
    pub fn transpose([a, b, c, d]: [V; 4]) -> [V; 4] {
        std::array::from_fn(|i| [a[i], b[i], c[i], d[i]])
    }
}

impl F4 {
    pub const ZERO: F4 = F4(imp::ZERO);

    #[inline(always)]
    pub fn new(x: [f32; LANES]) -> F4 {
        F4(imp::new(x))
    }

    #[inline(always)]
    pub fn splat(x: f32) -> F4 {
        F4::new([x; LANES])
    }

    #[inline(always)]
    pub fn lanes(self) -> [f32; LANES] {
        imp::lanes(self.0)
    }

    #[inline(always)]
    pub fn max(self, o: F4) -> F4 {
        F4(imp::max(self.0, o.0))
    }

    /// `self / by` where `by` is above 0, else 0.
    #[inline(always)]
    pub fn over(self, by: F4) -> F4 {
        F4(imp::where_positive(by.0, imp::div(self.0, by.0), imp::ZERO))
    }

    /// The four numbers' sum, in a fixed order.
    #[inline(always)]
    pub fn total(self) -> f32 {
        let [a, b, c, d] = self.lanes();
        a + b + c + d
    }

    /// 0 where `of` is above 0, else `self`.
    #[inline(always)]
    pub fn unless(self, of: F4) -> F4 {
        F4(imp::where_positive(of.0, imp::ZERO, self.0))
    }

    /// Whether any lane isn't 0.
    #[inline(always)]
    pub fn any(self) -> bool {
        imp::any(self.0)
    }

    /// Rows to columns: lane `i` of the `j`-th becomes lane `j` of the `i`-th.
    #[inline(always)]
    pub fn transpose(x: [F4; LANES]) -> [F4; LANES] {
        imp::transpose(x.map(|y| y.0)).map(F4)
    }
}

impl Add for F4 {
    type Output = F4;
    #[inline(always)]
    fn add(self, o: F4) -> F4 {
        F4(imp::add(self.0, o.0))
    }
}

impl Sub for F4 {
    type Output = F4;
    #[inline(always)]
    fn sub(self, o: F4) -> F4 {
        F4(imp::sub(self.0, o.0))
    }
}

impl Mul for F4 {
    type Output = F4;
    #[inline(always)]
    fn mul(self, o: F4) -> F4 {
        F4(imp::mul(self.0, o.0))
    }
}

/// Vectors seen as plain numbers.
#[inline(always)]
pub fn floats(x: &[F4]) -> &[f32] {
    // SAFETY: an F4 is four f32s in a row (`repr(transparent)` over a vector
    // or an array of them) and is aligned at least as strictly.
    unsafe { std::slice::from_raw_parts(x.as_ptr().cast(), x.len() * LANES) }
}

#[inline(always)]
pub fn floats_mut(x: &mut [F4]) -> &mut [f32] {
    // SAFETY: as in `floats`; every bit pattern is a valid f32 and F4.
    unsafe { std::slice::from_raw_parts_mut(x.as_mut_ptr().cast(), x.len() * LANES) }
}
