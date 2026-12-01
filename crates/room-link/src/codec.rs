use bytes::{Buf, BufMut, Bytes, BytesMut};

use crate::ids::InvalidId;

#[derive(Debug, thiserror::Error)]
pub enum DecodeError {
    #[error("frame of {len} bytes exceeds the limit of {limit}")]
    TooLarge { len: usize, limit: usize },
    #[error("empty frame")]
    Empty,
    #[error("unknown frame type {0:#04x}")]
    UnknownType(u8),
    #[error("frame ends early")]
    Truncated,
    #[error("frame has trailing bytes")]
    Trailing,
    #[error("varint too long")]
    VarintTooLong,
    #[error("invalid UTF-8 in {0}")]
    Utf8(&'static str),
    #[error("invalid value in {0}")]
    Value(&'static str),
    #[error(transparent)]
    Id(#[from] InvalidId),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// A typed frame: a type byte and a body.
pub trait Frame: Sized {
    fn frame_type(&self) -> u8;
    fn encode_body(&self, w: &mut Writer<'_>);
    fn decode(frame_type: u8, r: &mut Reader) -> Result<Self, DecodeError>;
    /// Largest frame of this type, counting the type byte.
    fn max_len(frame_type: u8) -> usize;
}

pub struct Writer<'a>(&'a mut BytesMut);

impl Writer<'_> {
    pub fn u8(&mut self, v: u8) -> &mut Self {
        self.0.put_u8(v);
        self
    }

    pub fn u16(&mut self, v: u16) -> &mut Self {
        self.0.put_u16_le(v);
        self
    }

    pub fn u32(&mut self, v: u32) -> &mut Self {
        self.0.put_u32_le(v);
        self
    }

    pub fn u64(&mut self, v: u64) -> &mut Self {
        self.0.put_u64_le(v);
        self
    }

    pub fn i32(&mut self, v: i32) -> &mut Self {
        self.0.put_i32_le(v);
        self
    }

    pub fn f64(&mut self, v: f64) -> &mut Self {
        self.0.put_f64_le(v);
        self
    }

    pub fn varint(&mut self, mut v: u64) -> &mut Self {
        while v >= 0x80 {
            self.0.put_u8((v as u8 & 0x7f) | 0x80);
            v >>= 7;
        }
        self.0.put_u8(v as u8);
        self
    }

    pub fn bytes(&mut self, v: &[u8]) -> &mut Self {
        self.varint(v.len() as u64);
        self.0.put_slice(v);
        self
    }

    pub fn string(&mut self, v: &str) -> &mut Self {
        self.bytes(v.as_bytes())
    }

    pub fn raw(&mut self, v: &[u8]) -> &mut Self {
        self.0.put_slice(v);
        self
    }
}

/// Reads a frame body. Slices share the frame's buffer.
pub struct Reader(Bytes);

impl Reader {
    pub fn new(body: Bytes) -> Reader {
        Reader(body)
    }

    pub fn remaining(&self) -> usize {
        self.0.len()
    }

    fn need(&self, n: usize) -> Result<(), DecodeError> {
        if self.0.len() < n {
            Err(DecodeError::Truncated)
        } else {
            Ok(())
        }
    }

    pub fn u8(&mut self) -> Result<u8, DecodeError> {
        self.need(1)?;
        Ok(self.0.get_u8())
    }

    pub fn u16(&mut self) -> Result<u16, DecodeError> {
        self.need(2)?;
        Ok(self.0.get_u16_le())
    }

    pub fn u32(&mut self) -> Result<u32, DecodeError> {
        self.need(4)?;
        Ok(self.0.get_u32_le())
    }

    pub fn u64(&mut self) -> Result<u64, DecodeError> {
        self.need(8)?;
        Ok(self.0.get_u64_le())
    }

    pub fn i32(&mut self) -> Result<i32, DecodeError> {
        self.need(4)?;
        Ok(self.0.get_i32_le())
    }

    pub fn f64(&mut self) -> Result<f64, DecodeError> {
        self.need(8)?;
        Ok(self.0.get_f64_le())
    }

    pub fn varint(&mut self) -> Result<u64, DecodeError> {
        let mut v: u64 = 0;
        for i in 0..10 {
            let b = self.u8()?;
            v |= u64::from(b & 0x7f) << (7 * i);
            if b < 0x80 {
                return Ok(v);
            }
        }
        Err(DecodeError::VarintTooLong)
    }

    pub fn bytes(&mut self) -> Result<Bytes, DecodeError> {
        let n = usize::try_from(self.varint()?).map_err(|_| DecodeError::Truncated)?;
        self.need(n)?;
        Ok(self.0.split_to(n))
    }

    pub fn string(&mut self, field: &'static str) -> Result<String, DecodeError> {
        let b = self.bytes()?;
        String::from_utf8(b.to_vec()).map_err(|_| DecodeError::Utf8(field))
    }

    /// The next `n` bytes, or fewer at the end, without reading them.
    pub fn peek(&self, n: usize) -> &[u8] {
        &self.0[..n.min(self.0.len())]
    }

    pub fn skip(&mut self, n: usize) {
        self.0.advance(n.min(self.0.len()));
    }

    pub fn rest(&mut self) -> Bytes {
        std::mem::take(&mut self.0)
    }

    pub fn end(&self) -> Result<(), DecodeError> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(DecodeError::Trailing)
        }
    }
}

/// Decodes the first frame in `src`, a `u32` little-endian length, a type byte and a body, and
/// removes it; None until `src` holds all of it.
pub fn decode_frame<F: Frame>(src: &mut BytesMut) -> Result<Option<F>, DecodeError> {
    if src.len() < 5 {
        if src.len() >= 4 && src[..4] == [0, 0, 0, 0] {
            return Err(DecodeError::Empty);
        }
        src.reserve(5 - src.len());
        return Ok(None);
    }
    let len = u32::from_le_bytes([src[0], src[1], src[2], src[3]]) as usize;
    if len == 0 {
        return Err(DecodeError::Empty);
    }
    let frame_type = src[4];
    let limit = F::max_len(frame_type);
    if len > limit {
        return Err(DecodeError::TooLarge { len, limit });
    }
    if src.len() < 4 + len {
        // Reserve in steps so a peer announcing a large frame can't make us allocate it up front.
        src.reserve((4 + len - src.len()).min(1 << 20));
        return Ok(None);
    }
    src.advance(5);
    let body = src.split_to(len - 1).freeze();
    let mut r = Reader::new(body);
    let frame = F::decode(frame_type, &mut r)?;
    r.end()?;
    Ok(Some(frame))
}

/// Appends `frame` to `dst` with its length and type byte. A frame over its type's limit is an
/// error, and leaves `dst` as it was.
pub fn encode_frame<F: Frame>(frame: &F, dst: &mut BytesMut) -> Result<(), std::io::Error> {
    let start = dst.len();
    dst.put_u32_le(0);
    dst.put_u8(frame.frame_type());
    frame.encode_body(&mut Writer(dst));
    let len = dst.len() - start - 4;
    if len > F::max_len(frame.frame_type()) {
        dst.truncate(start);
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("frame of {len} bytes exceeds its limit"),
        ));
    }
    dst[start..start + 4].copy_from_slice(&(len as u32).to_le_bytes());
    Ok(())
}

/// Encodes values with the frame encoding, outside a frame.
pub fn encode_with(f: impl FnOnce(&mut Writer<'_>)) -> Bytes {
    let mut buf = BytesMut::new();
    f(&mut Writer(&mut buf));
    buf.freeze()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varints_round_trip() {
        for v in [0u64, 1, 127, 128, 300, 1 << 35, u64::MAX] {
            let b = encode_with(|w| {
                w.varint(v);
            });
            let mut r = Reader::new(b);
            assert_eq!(r.varint().expect("valid varint"), v);
            r.end().expect("no trailing bytes");
        }
    }

    #[test]
    fn overlong_varint_is_rejected() {
        let mut r = Reader::new(Bytes::from_static(&[0xff; 11]));
        assert!(matches!(r.varint(), Err(DecodeError::VarintTooLong)));
    }
}
