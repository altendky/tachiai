//! What a provider's redirect means (#1237). Neither platform follows one:
//! the web's provider requests use the Fetch standard's `redirect: 'error'`
//! (as Android's WebView helpers do), which fails the request before any
//! next hop and never shows the redirect's status. Android's native
//! requests read the status, so they ask here and fail the request the same
//! way: as a request that got no answer.

use crate::export;

/// Whether a provider answer is a redirect: one of the Fetch standard's
/// redirect statuses (301, 302, 303, 307 or 308) naming a `Location`. Any
/// other status, a 300 or 304 included, or a redirect status without a
/// `Location`, is an ordinary answer with that status.
#[export]
pub fn provider_http_redirect(http_status: i32, has_location: bool) -> bool {
    has_location && matches!(http_status, 301 | 302 | 303 | 307 | 308)
}
