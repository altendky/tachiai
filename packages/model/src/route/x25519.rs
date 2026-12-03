//! X25519 public-key derivation (RFC 7748), for the WireGuard public key
//! shown beside a saved route. Mirrors `A/platform/network/X25519.kt`.

type Fe = [u64; 5];
const MASK: u64 = (1 << 51) - 1;

fn carry(mut wide: [u128; 5]) -> Fe {
    for index in 0..4 {
        wide[index + 1] += wide[index] >> 51;
        wide[index] &= u128::from(MASK);
    }
    wide[0] += (wide[4] >> 51) * 19;
    wide[4] &= u128::from(MASK);
    wide[1] += wide[0] >> 51;
    wide[0] &= u128::from(MASK);
    wide.map(|limb| limb as u64)
}

fn add(a: &Fe, b: &Fe) -> Fe {
    carry(std::array::from_fn(|index| u128::from(a[index] + b[index])))
}

fn sub(a: &Fe, b: &Fe) -> Fe {
    // a + 2p - b keeps every limb positive.
    const TWO_P: Fe = [
        0xFFFFFFFFFFFDA,
        0xFFFFFFFFFFFFE,
        0xFFFFFFFFFFFFE,
        0xFFFFFFFFFFFFE,
        0xFFFFFFFFFFFFE,
    ];
    carry(std::array::from_fn(|index| {
        u128::from(a[index] + TWO_P[index] - b[index])
    }))
}

fn mul(a: &Fe, b: &Fe) -> Fe {
    let m = |x: u64, y: u64| u128::from(x) * u128::from(y);
    let b19: [u64; 5] = std::array::from_fn(|index| b[index] * 19);
    carry([
        m(a[0], b[0]) + m(a[1], b19[4]) + m(a[2], b19[3]) + m(a[3], b19[2]) + m(a[4], b19[1]),
        m(a[0], b[1]) + m(a[1], b[0]) + m(a[2], b19[4]) + m(a[3], b19[3]) + m(a[4], b19[2]),
        m(a[0], b[2]) + m(a[1], b[1]) + m(a[2], b[0]) + m(a[3], b19[4]) + m(a[4], b19[3]),
        m(a[0], b[3]) + m(a[1], b[2]) + m(a[2], b[1]) + m(a[3], b[0]) + m(a[4], b19[4]),
        m(a[0], b[4]) + m(a[1], b[3]) + m(a[2], b[2]) + m(a[3], b[1]) + m(a[4], b[0]),
    ])
}

fn mul_small(a: &Fe, small: u64) -> Fe {
    carry(std::array::from_fn(|index| {
        u128::from(a[index]) * u128::from(small)
    }))
}

/// `z^(p-2)`: p - 2 = 2^255 - 21 has every bit below 255 set except bits 2 and 4.
fn invert(z: &Fe) -> Fe {
    let mut result: Fe = [1, 0, 0, 0, 0];
    for bit in (0..255).rev() {
        result = mul(&result, &result);
        if bit != 2 && bit != 4 {
            result = mul(&result, z);
        }
    }
    result
}

fn to_bytes(value: &Fe) -> [u8; 32] {
    let mut h = *value;
    for _ in 0..3 {
        for index in 0..4 {
            h[index + 1] += h[index] >> 51;
            h[index] &= MASK;
        }
        h[0] += (h[4] >> 51) * 19;
        h[4] &= MASK;
    }
    // Every limb is now below 2^51; subtract p once if h >= p.
    let mut q = (h[0] + 19) >> 51;
    for limb in &h[1..] {
        q = (limb + q) >> 51;
    }
    h[0] += 19 * q;
    for index in 0..4 {
        h[index + 1] += h[index] >> 51;
        h[index] &= MASK;
    }
    h[4] &= MASK;
    let mut out = [0u8; 32];
    let mut accumulator: u128 = 0;
    let mut bits = 0;
    let mut at = 0;
    for limb in h {
        accumulator |= u128::from(limb) << bits;
        bits += 51;
        while bits >= 8 && at < 32 {
            out[at] = accumulator as u8;
            accumulator >>= 8;
            bits -= 8;
            at += 1;
        }
    }
    if at < 32 {
        out[at] = accumulator as u8;
    }
    out
}

fn swap(condition: u64, a: &mut Fe, b: &mut Fe) {
    let mask = 0u64.wrapping_sub(condition);
    for index in 0..5 {
        let difference = mask & (a[index] ^ b[index]);
        a[index] ^= difference;
        b[index] ^= difference;
    }
}

/// The public key of a 32-byte private key.
pub fn public_key(private: &[u8; 32]) -> [u8; 32] {
    let mut scalar = *private;
    scalar[0] &= 248;
    scalar[31] = (scalar[31] & 127) | 64;
    let x1: Fe = [9, 0, 0, 0, 0];
    let (mut x2, mut z2): (Fe, Fe) = ([1, 0, 0, 0, 0], [0; 5]);
    let (mut x3, mut z3) = (x1, [1, 0, 0, 0, 0]);
    let mut swapped = 0u64;
    for t in (0..255).rev() {
        let bit = u64::from((scalar[t / 8] >> (t % 8)) & 1);
        swapped ^= bit;
        swap(swapped, &mut x2, &mut x3);
        swap(swapped, &mut z2, &mut z3);
        swapped = bit;
        let a = add(&x2, &z2);
        let aa = mul(&a, &a);
        let b = sub(&x2, &z2);
        let bb = mul(&b, &b);
        let e = sub(&aa, &bb);
        let c = add(&x3, &z3);
        let d = sub(&x3, &z3);
        let da = mul(&d, &a);
        let cb = mul(&c, &b);
        let sum = add(&da, &cb);
        x3 = mul(&sum, &sum);
        let difference = sub(&da, &cb);
        z3 = mul(&x1, &mul(&difference, &difference));
        x2 = mul(&aa, &bb);
        z2 = mul(&e, &add(&aa, &mul_small(&e, 121_665)));
    }
    swap(swapped, &mut x2, &mut x3);
    swap(swapped, &mut z2, &mut z3);
    scalar.fill(0);
    to_bytes(&mul(&x2, &invert(&z2)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::{from_hex, hex};

    #[test]
    fn rfc7748_key_pairs() {
        for (private, public) in [
            (
                "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a",
                "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a",
            ),
            (
                "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb",
                "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f",
            ),
        ] {
            let key: [u8; 32] = from_hex(private).unwrap().try_into().unwrap();
            assert_eq!(hex(&public_key(&key)), public);
        }
    }
}
