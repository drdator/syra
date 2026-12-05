import UIKit
import WebKit

/// The app: the web UI (the same one as on the web, built into the bundle) in a web view, and
/// the native engine it plays. See src/engine/native.ts in the web app for the other end.
///
///   page -> app   syraEngine: one protocol message for the engine, as JSON text
///                 syraHost:   { op: start | wake | rest | file | data | share | copy }
///   app -> page   window.__syraNative.events([...]), .started(error?), .asleep()
final class AppViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    /// The page's background (--desk in the web app), behind the web view while it loads.
    static let background = UIColor(red: 0x17 / 255.0, green: 0x18 / 255.0, blue: 0x1A / 255.0, alpha: 1)

    /// For the page before its own scripts run: an app is not pinch-zoomed.
    private static let pageSetup = """
        (function () {
          var m = document.querySelector('meta[name=viewport]');
          if (m) m.setAttribute('content', m.getAttribute('content') + ', maximum-scale=1, user-scalable=no');
        })();
        """

    private let audio = AudioOutput()
    private let files = FileShare()
    private var webView: WKWebView!
    private var link: CADisplayLink?
    private var backgroundTimer: Timer?

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        // The UI's phone layout is a landscape one.
        UIDevice.current.userInterfaceIdiom == .phone ? .landscape : .all
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background

        // The web view and the display link keep what they are given: hand them a go-between.
        let relay = Relay(self)
        let configuration = WKWebViewConfiguration()
        let web = (Bundle.main.resourceURL ?? Bundle.main.bundleURL).appendingPathComponent("dist", isDirectory: true)
        configuration.setURLSchemeHandler(BundleFiles(root: web), forURLScheme: BundleFiles.scheme)
        configuration.userContentController.add(relay, name: "syraEngine")
        configuration.userContentController.add(relay, name: "syraHost")
        configuration.userContentController.addUserScript(WKUserScript(source: Self.pageSetup, injectionTime: .atDocumentEnd, forMainFrameOnly: true))

        let webView = WKWebView(frame: view.bounds, configuration: configuration)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.isOpaque = false
        webView.backgroundColor = Self.background
        webView.scrollView.backgroundColor = Self.background
        // The page lays itself out to the screen's edges and keeps clear of the notch itself.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsLinkPreview = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
        view.addSubview(webView)
        self.webView = webView

        // The engine's reports are read once a frame while the output runs.
        let link = CADisplayLink(target: relay, selector: #selector(Relay.tick))
        link.isPaused = true
        link.add(to: .main, forMode: .common)
        self.link = link

        audio.onRunningChange = { [weak self] in self?.outputChanged() }
        audio.onAsleep = { [weak self] in self?.call("asleep()") }

        webView.load(URLRequest(url: BundleFiles.start))
    }

    // MARK: - The app's life

    func didEnterBackground() {
        audio.didEnterBackground()
        // No frames in the background. Go on reading the reports, slowly, as long as the music
        // keeps the app running: the page should not fall behind, and the output should notice
        // when the transport stops.
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.pump() }
        RunLoop.main.add(timer, forMode: .common)
        backgroundTimer?.invalidate()
        backgroundTimer = timer
    }

    func willEnterForeground() {
        backgroundTimer?.invalidate()
        backgroundTimer = nil
        audio.willEnterForeground()
        pump()
    }

    // MARK: - Engine to page

    /// Hand the engine's reports to the page.
    fileprivate func pump() {
        guard let json = audio.poll() else { return }
        call("events(\(json))")
    }

    private func outputChanged() {
        // What the last buffer left behind.
        pump()
        link?.isPaused = !audio.isRunning
    }

    private func call(_ method: String) {
        webView.evaluateJavaScript("window.__syraNative&&window.__syraNative.\(method);void 0", completionHandler: nil)
    }

    // MARK: - Page to engine and app

    fileprivate func receive(_ message: WKScriptMessage) {
        // Only the app's own page.
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == BundleFiles.scheme else { return }
        switch message.name {
        case "syraEngine":
            guard let json = message.body as? String else { return }
            audio.post(json)
            // With the output off the message was applied at once: so are its reports.
            if !audio.isRunning { pump() }
        case "syraHost":
            guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return }
            hostMessage(op, body)
        default:
            break
        }
    }

    private func hostMessage(_ op: String, _ body: [String: Any]) {
        let text = { (key: String) in body[key] as? String ?? "" }
        switch op {
        case "start":
            do {
                try audio.prepare()
                call("started()")
            } catch {
                call("started(\(Self.literal(error.localizedDescription)))")
            }
        case "wake":
            audio.wake()
        case "rest":
            audio.rest()
        case "file":
            files.begin(id: text("id"), name: text("name"))
        case "data":
            files.append(id: text("id"), base64: text("data"))
        case "share":
            if let url = files.finish(id: text("id")) { share(url) }
        case "copy":
            UIPasteboard.general.string = text("text")
        default:
            break
        }
    }

    /// The share sheet for a file from the page: Save to Files, AirDrop, another app.
    private func share(_ url: URL) {
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in FileShare.remove(url) }
        if let popover = sheet.popoverPresentationController {
            // An iPad shows it as a popover, which wants a place: the middle of the screen.
            popover.sourceView = view
            popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
            popover.permittedArrowDirections = []
        }
        if presentedViewController != nil { dismiss(animated: false) }
        present(sheet, animated: true)
    }

    /// `text` as a JavaScript string literal.
    private static func literal(_ text: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [text]), let json = String(data: data, encoding: .utf8) else {
            return "\"error\""
        }
        return String(json.dropFirst().dropLast())
    }

    // MARK: - WKNavigationDelegate, WKUIDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.cancel)
            return
        }
        if scheme == BundleFiles.scheme || scheme == "about" || scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        // Anything else is not the app: a link goes to the browser.
        if action.navigationType == .linkActivated, ["http", "https", "mailto"].contains(scheme) {
            UIApplication.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // A link that asks for a new window.
        if let url = action.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            UIApplication.shared.open(url)
        }
        return nil
    }

    #if DEBUG
    /// For trying the app from a script, in debug builds only: launched with
    /// `-syraScript '<the body of an async JavaScript function>'`, the app runs it in the page once
    /// that has loaded and writes what it returns to tmp/syra-script.txt in its container.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let script = UserDefaults.standard.string(forKey: "syraScript") else { return }
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("syra-script.txt")
        try? FileManager.default.removeItem(at: out)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
                let text: String
                switch result {
                case .success(let value): text = String(describing: value)
                case .failure(let error): text = "error: \(error)"
                }
                try? text.write(to: out, atomically: true, encoding: .utf8)
            }
        }
    }
    #endif

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // The system threw the page out (memory, mostly). Stop the music, which nobody could
        // stop otherwise, and load the page again: it keeps its song in its own storage.
        audio.post("{\"t\":\"stop\"}")
        webView.load(URLRequest(url: BundleFiles.start))
    }
}

/// Stands between the web view (and the display link), which hold on to their handlers, and
/// the view controller.
private final class Relay: NSObject, WKScriptMessageHandler {
    private weak var owner: AppViewController?

    init(_ owner: AppViewController) {
        self.owner = owner
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        owner?.receive(message)
    }

    @objc func tick() {
        owner?.pump()
    }
}
