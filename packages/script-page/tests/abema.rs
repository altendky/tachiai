//! ABEMA's pinned public bundles with Android's metadata page script, offline:
//! the modules load and the guest step builds and asks the guest login.
//!
//! The bundles are not in the repository. Set `TACHIAI_ABEMA_PUBLIC_ASSETS`
//! to a directory holding them under their pinned names (application.js,
//! support.js, utilities.js, legacy.js), checked against
//! providers/abema/bundles.json, and run with `--ignored`. Nothing is sent
//! anywhere: the host here answers no request.

use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};
use std::thread;
use std::time::{Duration, Instant};

use tachiai_script_page::{ScriptPage, ScriptPageHost, ScriptPageSetup, ScriptRequest};

struct Unpark(thread::Thread);

impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    let waker = Waker::from(Arc::new(Unpark(thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        thread::park_timeout(Duration::from_millis(50));
    }
}

/// Keeps what was asked, and answers nothing.
#[derive(Default)]
struct Host {
    asked: Mutex<Vec<(String, String, usize)>>,
}

impl ScriptPageHost for Host {
    fn send(&self, _id: u64, request: ScriptRequest) {
        let length = request.body.as_ref().map_or(0, Vec::len);
        self.asked
            .lock()
            .unwrap()
            .push((request.method, request.url, length));
    }

    fn cancel(&self, _id: u64) {}
}

#[test]
#[ignore = "needs ABEMA's public bundles in TACHIAI_ABEMA_PUBLIC_ASSETS"]
fn the_guest_page_loads_the_bundles_and_asks_the_guest_login() {
    let assets = std::env::var("TACHIAI_ABEMA_PUBLIC_ASSETS").expect("TACHIAI_ABEMA_PUBLIC_ASSETS");
    let root =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/android/app/src/main/assets/abema");
    let read = |path: &Path| std::fs::read_to_string(path).unwrap();
    let control = read(&root.join("metadata-runtime.js"))
        .replace("__ABEMA_REQUEST_MS__", "15000")
        .replace("__DASH_MANIFEST_BYTES__", "8388608");
    let mut scripts = vec![control];
    for name in ["support.js", "utilities.js", "application.js", "legacy.js"] {
        scripts.push(read(&Path::new(&assets).join(name)));
    }
    let nonce = "0123456789abcdef0123456789abcdef";
    let start = read(&root.join("metadata-runtime-initialize.js"))
        .replace("__NONCE__", nonce)
        .replace("__OPERATION__", "GUEST_ONLY")
        .replace("__ACCOUNT_ARGUMENT__", "");
    let host = Arc::new(Host::default());
    let opened = Instant::now();
    let page = ScriptPage::new(
        ScriptPageSetup {
            address: "https://abema.tv/".into(),
            policy: "default-src 'none'; script-src 'none'; connect-src https://abema.tv/api/auth/login/guest".into(),
            scripts,
            start,
            user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
                .into(),
            language: "en-US".into(),
            platform: "iPhone".into(),
            time_zone: "Asia/Tokyo".into(),
        },
        host.clone(),
    );
    let name = format!("__tachiaiGuest_{nonce}");
    let call =
        |function: &str| block_on(page.call(name.clone(), function.into(), "[]".into())).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut status = call("status");
    while status.as_deref() != Some(r#"{"state":"READY","failure":"NONE"}"#)
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(20));
        status = call("status");
    }
    println!("ready after {} ms", opened.elapsed().as_millis());
    assert_eq!(
        status.as_deref(),
        Some(r#"{"state":"READY","failure":"NONE"}"#)
    );
    let asked_at = Instant::now();
    let handle = call("guest");
    assert!(handle.is_some(), "the guest step answered nothing");
    let deadline = Instant::now() + Duration::from_secs(10);
    while host.asked.lock().unwrap().is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    println!(
        "guest login asked after {} ms",
        asked_at.elapsed().as_millis()
    );
    let asked = host.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].0, "POST");
    assert_eq!(asked[0].1, "https://abema.tv/api/auth/login/guest");
    assert!(asked[0].2 > 0);
}
