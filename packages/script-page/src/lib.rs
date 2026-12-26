//! A page without a browser (#1980): ABEMA's pinned scripts and the app's
//! page scripts, run in QuickJS-ng on a thread of their own, for hosts that
//! have no web view, such as Apple TV.
//!
//! The page has the browser objects those scripts use (`prelude.js`), and
//! no document. It reaches the network only through [`ScriptPageHost`], and
//! only at addresses its content security policy's `connect-src` allows,
//! as a web view would; the host makes each request on the page's route.
//! The page's scripts take `fetch` before ABEMA's code runs and replace it,
//! as they do in a web view, and nothing else of the host is left on the
//! global object.
//!
//! Nothing here logs or keeps what the page asks or is answered.

mod bytes;
mod engine;
mod oneshot;
mod policy;

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

/// What a page is, before it starts.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptPageSetup {
    /// The address the page has. Nothing is loaded from it.
    pub address: String,
    /// Its content security policy; only `connect-src` (or `default-src`)
    /// applies, to the requests its scripts make.
    pub policy: String,
    /// Run in this order, each as a classic script.
    pub scripts: Vec<String>,
    /// Run after them.
    pub start: String,
    /// `navigator.userAgent`, `language` and `platform`.
    pub user_agent: String,
    pub language: String,
    pub platform: String,
    /// The IANA time zone `Intl.DateTimeFormat` resolves, which QuickJS,
    /// without `Intl`, cannot know.
    pub time_zone: String,
}

/// A request or answer header.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptHeader {
    pub name: String,
    pub value: String,
}

/// A request the page asks the host to make.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Clone, PartialEq, Eq)]
pub struct ScriptRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<ScriptHeader>,
    pub body: Option<Vec<u8>>,
    /// Whether to follow a redirect the policy allows; otherwise a redirect
    /// fails the request, as `redirect: 'error'` does.
    pub follow_redirects: bool,
}

impl fmt::Debug for ScriptRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ScriptRequest")
    }
}

/// The host's answer to a request.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Clone, PartialEq, Eq)]
pub struct ScriptResponse {
    pub status: u16,
    /// The final address, after redirects.
    pub url: String,
    pub redirected: bool,
    pub headers: Vec<ScriptHeader>,
    pub body: Vec<u8>,
}

impl fmt::Debug for ScriptResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ScriptResponse")
    }
}

/// The page ended, or was never able to start. It answers nothing more.
#[cfg_attr(feature = "uniffi", derive(uniffi::Error))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptPageError {
    Ended,
}

impl fmt::Display for ScriptPageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the page ended")
    }
}

impl std::error::Error for ScriptPageError {}

/// Makes the page's requests. Called on the page's thread; it should start
/// the request and return, then answer with [`ScriptPage::received`].
#[cfg_attr(feature = "uniffi", uniffi::export(with_foreign))]
pub trait ScriptPageHost: Send + Sync {
    /// Starts request `id`, which the page's policy allows.
    fn send(&self, id: u64, request: ScriptRequest);
    /// Stops request `id`; its answer, if any, is no longer read.
    fn cancel(&self, id: u64);
}

pub(crate) enum Command {
    Step {
        name: String,
        function: String,
        arguments: String,
        reply: oneshot::Sender<Result<Option<String>, ScriptPageError>>,
    },
    Received {
        id: u64,
        response: Option<ScriptResponse>,
    },
}

/// One page and its thread.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct ScriptPage {
    commands: Mutex<Option<Sender<Command>>>,
    policy: policy::Policy,
    closed: Arc<AtomicBool>,
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl ScriptPage {
    /// Starts the page: its thread runs the scripts and then `start`.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(setup: ScriptPageSetup, host: Arc<dyn ScriptPageHost>) -> Arc<Self> {
        let (sender, receiver) = mpsc::channel();
        let policy = policy::Policy::new(&setup.address, &setup.policy);
        let closed = Arc::new(AtomicBool::new(false));
        let started = engine::start(setup, host, policy.clone(), receiver, closed.clone());
        Arc::new(ScriptPage {
            commands: Mutex::new(started.then_some(sender)),
            policy,
            closed,
        })
    }

    /// Calls `window[name][function](...arguments)`, `arguments` being a
    /// JSON array, and gives its value as text: a string as it is, anything
    /// else as JSON, and none for `undefined`, `null` or an exception.
    pub async fn call(
        &self,
        name: String,
        function: String,
        arguments: String,
    ) -> Result<Option<String>, ScriptPageError> {
        let (reply, answer) = oneshot::channel();
        {
            let commands = self.commands.lock().map_err(|_| ScriptPageError::Ended)?;
            let sender = commands.as_ref().ok_or(ScriptPageError::Ended)?;
            sender
                .send(Command::Step {
                    name,
                    function,
                    arguments,
                    reply,
                })
                .map_err(|_| ScriptPageError::Ended)?;
        }
        answer.await.unwrap_or(Err(ScriptPageError::Ended))
    }

    /// The answer to request `id`; none when it failed.
    pub fn received(&self, id: u64, response: Option<ScriptResponse>) {
        if let Ok(commands) = self.commands.lock()
            && let Some(sender) = commands.as_ref()
        {
            let _ = sender.send(Command::Received { id, response });
        }
    }

    /// Whether the page's policy allows `url`: for each redirect the host
    /// would follow.
    pub fn allows(&self, url: String) -> bool {
        self.policy.allows(&url)
    }

    /// Ends the page: running script stops, and its thread ends.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Ok(mut commands) = self.commands.lock() {
            commands.take();
        }
    }
}

impl Drop for ScriptPage {
    fn drop(&mut self) {
        self.close();
    }
}
