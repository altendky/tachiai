import TachiaiHost
import UIKit

/// ABEMA's account page for a renewal (Android's `AbemaRenewalBrowser`,
/// #1777): the sign-in page's browser, with the instance's website data, its
/// route, rules and extension, in a view nobody sees. ABEMA's remembered
/// login makes its own email request there; nothing is entered and nothing
/// is shown.
@available(iOS 18.4, *)
enum AbemaRenewalPage {
    /// Opens `page` out of sight; gives what closes it, or nil without a
    /// window to hold it.
    @MainActor
    static func open(_ page: AbemaSignIn) -> (@MainActor () -> Void)? {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else {
            return nil
        }
        // WebKit puts the scripts of a view outside the window to sleep.
        let host = UIView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        host.alpha = 0.01
        host.isUserInteractionEnabled = false
        host.accessibilityElementsHidden = true
        window.insertSubview(host, at: 0)
        let browser = AbemaSignInBrowser(signIn: page)
        browser.open(in: host)
        return {
            browser.close()
            host.removeFromSuperview()
        }
    }
}
