//! Safe wrapper over the C shim in `shim/bergamot_shim.cpp`.

use std::ffi::{CStr, CString, c_char};
use std::ptr;

use anyhow::{Result, bail};

#[repr(C)]
struct RawEngine {
    _private: [u8; 0],
}

unsafe extern "C" {
    fn bt_engine_new(
        config: *const c_char,
        workers: usize,
        error: *mut *mut c_char,
    ) -> *mut RawEngine;
    fn bt_translate(
        engine: *mut RawEngine,
        inputs: *const *const c_char,
        count: usize,
        outputs: *mut *mut c_char,
        error: *mut *mut c_char,
    ) -> i32;
    fn bt_free_string(text: *mut c_char);
    fn bt_engine_free(engine: *mut RawEngine);
}

/// Takes ownership of a string the shim allocated.
unsafe fn take(text: *mut c_char) -> String {
    // SAFETY: the shim returns a NUL-terminated malloc'd string or null.
    unsafe {
        if text.is_null() {
            return String::new();
        }
        let owned = CStr::from_ptr(text).to_string_lossy().into_owned();
        bt_free_string(text);
        owned
    }
}

/// A loaded translation model with its service.
pub struct Engine {
    raw: *mut RawEngine,
}

// The shim's services serialise their own work; the engine is used from one
// thread at a time here.
unsafe impl Send for Engine {}

impl Engine {
    /// Loads a model from a Bergamot/Marian YAML configuration. `workers` 0
    /// translates on the calling thread; more starts that many workers.
    pub fn new(config_yaml: &str, workers: usize) -> Result<Self> {
        let config = CString::new(config_yaml)?;
        let mut error = ptr::null_mut();
        // SAFETY: valid C string; error is an out pointer.
        let raw = unsafe { bt_engine_new(config.as_ptr(), workers, &mut error) };
        if raw.is_null() {
            // SAFETY: error came from the shim.
            bail!("bergamot: {}", unsafe { take(error) });
        }
        Ok(Self { raw })
    }

    /// Translates each input as its own request (with sentence splitting
    /// inside Bergamot), in one call so that a multi-worker engine can run
    /// them in parallel.
    pub fn translate(&mut self, inputs: &[&str]) -> Result<Vec<String>> {
        let owned: Vec<CString> = inputs
            .iter()
            .map(|text| CString::new(*text))
            .collect::<Result<_, _>>()?;
        let pointers: Vec<*const c_char> = owned.iter().map(|text| text.as_ptr()).collect();
        let mut outputs: Vec<*mut c_char> = vec![ptr::null_mut(); inputs.len()];
        let mut error = ptr::null_mut();
        // SAFETY: arrays sized to `inputs.len()`; the engine is live.
        let status = unsafe {
            bt_translate(
                self.raw,
                pointers.as_ptr(),
                pointers.len(),
                outputs.as_mut_ptr(),
                &mut error,
            )
        };
        if status != 0 {
            // SAFETY: error came from the shim.
            bail!("bergamot: {}", unsafe { take(error) });
        }
        // SAFETY: each output is a shim-allocated string.
        Ok(outputs
            .into_iter()
            .map(|text| unsafe { take(text) })
            .collect())
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: raw came from bt_engine_new and is freed once.
        unsafe { bt_engine_free(self.raw) };
    }
}
