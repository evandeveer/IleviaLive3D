import UIKit
import WebKit

final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {

    private let homeURL = URL(string: "https://ilevia-live-map.web.app/")!
    private let host = "ilevia-live-map.web.app"
    private let background = UIColor(red: 0x16 / 255, green: 0x18 / 255, blue: 0x1D / 255, alpha: 1)

    private var webView: WKWebView!
    private let offlineButton = UIButton(type: .system)

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = background

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "IleviaLiveApp/1.0"

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = background
        webView.scrollView.backgroundColor = background
        // Le site gère lui-même les zones sûres (viewport-fit=cover + env(safe-area-inset-*)).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)

        offlineButton.setTitle("Pas de connexion. Touchez pour réessayer.", for: .normal)
        offlineButton.setTitleColor(.white, for: .normal)
        offlineButton.titleLabel?.font = .systemFont(ofSize: 18)
        offlineButton.titleLabel?.numberOfLines = 0
        offlineButton.titleLabel?.textAlignment = .center
        offlineButton.backgroundColor = background
        offlineButton.isHidden = true
        offlineButton.translatesAutoresizingMaskIntoConstraints = false
        offlineButton.addTarget(self, action: #selector(retry), for: .touchUpInside)
        view.addSubview(offlineButton)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            offlineButton.topAnchor.constraint(equalTo: view.topAnchor),
            offlineButton.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            offlineButton.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 32),
            offlineButton.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -32),
        ])

        webView.load(URLRequest(url: homeURL))
    }

    @objc private func retry() {
        offlineButton.isHidden = true
        if webView.url == nil {
            webView.load(URLRequest(url: homeURL))
        } else {
            webView.reload()
        }
    }

    private func isInternal(_ url: URL) -> Bool {
        url.host == host || url.scheme == "about" || url.scheme == "blob" || url.scheme == "data"
    }

    // Liens externes : ouverts dans Safari.
    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.allow) }
        if isInternal(url) || navigationAction.targetFrame?.isMainFrame == false {
            decisionHandler(.allow)
        } else {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
        }
    }

    // target="_blank" / window.open
    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isInternal(url) {
                webView.load(navigationAction.request)
            } else {
                UIApplication.shared.open(url)
            }
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showOfflineIfNeeded(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showOfflineIfNeeded(error)
    }

    private func showOfflineIfNeeded(_ error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled { return }
        offlineButton.isHidden = false
    }

    // Le processus web peut être tué en arrière-plan : on recharge.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }
}
