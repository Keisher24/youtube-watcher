import AppKit
import WebKit
import Sparkle

final class WatcherApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply, WKURLSchemeHandler, NSMenuItemValidation {
    var updaterController: SPUStandardUpdaterController!
    var automaticChecksItem: NSMenuItem!
    var terminationRequested = false
    var window: NSWindow!
    var web: WKWebView!
    var backend: Process?
    var serviceReady = false
    var serviceInput: FileHandle?
    var pending: [String: ([String: Any]) -> Void] = [:]
    var buffer = Data()
    var downloadName = "workspace.md"
    var nodePaths: [String] { [ProcessInfo.processInfo.environment["YT_WATCHER_NODE"] ?? "", "/opt/homebrew/bin/node", "/usr/local/bin/node"] }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        updaterController = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: nil, userDriverDelegate: nil)
        setupMenu()
        updaterController.startUpdater()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1380, height: 930), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "YT Watcher"
        window.minSize = NSSize(width: 700, height: 650)
        window.backgroundColor = NSColor(red: 0.984, green: 0.980, blue: 0.969, alpha: 1)
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.setURLSchemeHandler(self, forURLScheme: "watcher")
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "watcher")
        web = WKWebView(frame: window.contentView!.bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        web.uiDelegate = self
        window.contentView = web
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        startBackend()
    }
    func setupMenu() {
        let bar = NSMenu()
        let appItem = NSMenuItem()
        bar.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About YT Watcher", action: #selector(about), keyEquivalent: "")
        let updateItem = appMenu.addItem(withTitle: "Check for Updates…", action: #selector(SPUStandardUpdaterController.checkForUpdates(_:)), keyEquivalent: "")
        updateItem.target = updaterController
        automaticChecksItem = appMenu.addItem(withTitle: "Automatically Check for Updates", action: #selector(toggleUpdateChecks), keyEquivalent: "")
        automaticChecksItem.target = self
        appMenu.addItem(withTitle: "Run first-time setup…", action: #selector(openSetup), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Hide YT Watcher", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit YT Watcher", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem()
        bar.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        for (title, action, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        editItem.submenu = edit
        let windowItem = NSMenuItem()
        bar.addItem(windowItem)
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.zoom(_:)), keyEquivalent: "")
        windowItem.submenu = windowMenu
        NSApp.mainMenu = bar
        NSApp.windowsMenu = windowMenu
    }
    @objc func toggleUpdateChecks() {
        updaterController.updater.automaticallyChecksForUpdates.toggle()
    }
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem === automaticChecksItem {
            menuItem.state = updaterController.updater.automaticallyChecksForUpdates ? .on : .off
        }
        return true
    }
    @objc func openSetup() {
        if let setup = Bundle.main.resourceURL?.appendingPathComponent("scripts/setup-mac.command") { NSWorkspace.shared.open(setup) }
    }
    @objc func about() {
        NSApp.orderFrontStandardAboutPanel(options: [.applicationName: "YT Watcher", .applicationVersion: "\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "") (build \(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""))", .credits: NSAttributedString(string: "Your personal video workspace.\nPowered by the watch video engine.")])
    }
    func startBackend() {
        guard let resource = Bundle.main.resourceURL,
              let node = nodePaths.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            let alert = NSAlert()
            alert.messageText = "First-time setup is needed"
            alert.informativeText = "Run Setup-YT-Watcher.command from the downloaded folder to install Node.js, Python, local video tools and WhisperX. Then install and sign in to your own Codex or Claude Code CLI for automatic answers."
            alert.addButton(withTitle: "Open setup")
            alert.addButton(withTitle: "Close")
            if alert.runModal() == .alertFirstButtonReturn, let setup = Bundle.main.resourceURL?.appendingPathComponent("scripts/setup-mac.command") { NSWorkspace.shared.open(setup) }
            return
        }
        let process = Process()
        backend = process
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [resource.appendingPathComponent("src/bridge.mjs").path]
        process.currentDirectoryURL = resource
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + (env["PATH"] ?? "")
        if env["YT_WATCHER_DATA"] == nil {
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            env["YT_WATCHER_DATA"] = support.appendingPathComponent("YT Watcher").path
        }
        if env["YT_WATCHER_PYTHON"] == nil {
            env["YT_WATCHER_PYTHON"] = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"].first(where: { FileManager.default.isExecutableFile(atPath: $0) }) ?? "python3"
        }
        process.environment = env
        let output = Pipe()
        let input = Pipe()
        process.standardInput = input
        serviceInput = input.fileHandleForWriting
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            DispatchQueue.main.async {
                guard let self = self else { return }
                // Join bytes, not text. A chunk can end in the middle of a character, and decoding it alone would lose it.
                self.buffer.append(data)
                while let newline = self.buffer.firstIndex(of: 10) {
                    let line = Data(self.buffer[..<newline])
                    self.buffer = Data(self.buffer[self.buffer.index(after: newline)...])
                    guard let payload = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
                    if payload["ready"] as? Bool == true && !self.serviceReady {
                        self.serviceReady = true
                        self.web.load(URLRequest(url: URL(string: "watcher://app/")!))
                    } else if let id = payload["id"] as? String, let callback = self.pending.removeValue(forKey: id) {
                        callback(payload)
                    }
                }
            }
        }
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                if self?.terminationRequested == true { NSApp.reply(toApplicationShouldTerminate: true) }
                else if NSApp.isRunning { self?.showError("The local video service stopped. Quit and reopen YT Watcher to reconnect. Your saved workspaces are preserved.") }
            }
        }
        do { try process.run() } catch { showError("Could not start the local service: \(error.localizedDescription)") }
    }
    func showError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "YT Watcher needs attention"
        alert.informativeText = message
        alert.runModal()
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    // Sparkle and normal Quit both wait for the backend to cancel children and flush history.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let backend = backend, backend.isRunning else { return .terminateNow }
        if !terminationRequested {
            terminationRequested = true
            backend.terminate()
        }
        return .terminateLater
    }
    func applicationWillTerminate(_ notification: Notification) {
        backend?.terminationHandler = nil
        backend?.terminate()
    }
    func isLocal(_ url: URL) -> Bool { url.host == "app" && url.scheme == "watcher" }
    func send(_ request: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard serviceReady else { completion(["status": 503, "body": ["error": "Local service is not ready."]]); return }
        var message = request
        let id = UUID().uuidString
        message["id"] = id
        pending[id] = completion
        do {
            var data = try JSONSerialization.data(withJSONObject: message)
            data.append(10)
            try serviceInput?.write(contentsOf: data)
        } catch {
            pending.removeValue(forKey: id)
            completion(["status": 500, "body": ["error": error.localizedDescription]])
        }
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url, isLocal(url), let body = message.body as? [String: Any] else { replyHandler(nil, "Untrusted app frame."); return }
        if let action = body["action"] as? String {
            if action == "copy", let text = body["text"] as? String {
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string); replyHandler(true, nil)
            } else if action == "paste" {
                replyHandler(NSPasteboard.general.string(forType: .string) ?? "", nil)
            } else if action == "export", let text = body["text"] as? String {
                let panel = NSSavePanel(); panel.nameFieldStringValue = body["filename"] as? String ?? "workspace.md"
                panel.beginSheetModal(for: window) { response in
                    if response == .OK, let url = panel.url {
                        do { try text.write(to: url, atomically: true, encoding: .utf8); replyHandler(true, nil) }
                        catch { replyHandler(nil, error.localizedDescription) }
                    } else { replyHandler(false, nil) }
                }
            } else { replyHandler(nil, "Unknown app action.") }
        } else {
            send(body) { result in replyHandler(result, nil) }
        }
    }
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, isLocal(url) else { urlSchemeTask.didFailWithError(NSError(domain: "Watcher", code: 403)); return }
        if url.path.hasPrefix("/api/") {
            let route = url.path + (url.query.map { "?" + $0 } ?? "")
            send(["route": route, "method": "GET"]) { result in
                guard let encoded = result["base64"] as? String, let data = Data(base64Encoded: encoded) else { urlSchemeTask.didFailWithError(NSError(domain: "Watcher", code: 404)); return }
                let headers = result["headers"] as? [String: String] ?? [:]
                urlSchemeTask.didReceive(URLResponse(url: url, mimeType: headers["content-type"] ?? "image/jpeg", expectedContentLength: data.count, textEncodingName: nil))
                urlSchemeTask.didReceive(data); urlSchemeTask.didFinish()
            }
            return
        }
        let assets = ["/": "index.html", "": "index.html", "/app.js": "app.js", "/style.css": "style.css", "/icon.svg": "icon.svg"]
        guard let name = assets[url.path], let resource = Bundle.main.resourceURL, let data = try? Data(contentsOf: resource.appendingPathComponent("web/" + name)) else { urlSchemeTask.didFailWithError(NSError(domain: "Watcher", code: 404)); return }
        let mime = name.hasSuffix(".html") ? "text/html" : name.hasSuffix(".js") ? "application/javascript" : name.hasSuffix(".css") ? "text/css" : "image/svg+xml"
        urlSchemeTask.didReceive(URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: "utf-8"))
        urlSchemeTask.didReceive(data); urlSchemeTask.didFinish()
    }
    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
    func openExternal(_ url: URL) { if ["https", "http"].contains(url.scheme ?? "") || (url.scheme == "obsidian" && url.host == "open") { NSWorkspace.shared.open(url) } }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if navigationAction.shouldPerformDownload { decisionHandler(.download) }
        else if isLocal(url) || url.scheme == "blob" { decisionHandler(.allow) }
        else { openExternal(url); decisionHandler(.cancel) }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { openExternal(url) }
        return nil
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert(); alert.messageText = message
        alert.addButton(withTitle: "Delete"); alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = suggestedFilename
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.url : nil) }
    }
}
let app = NSApplication.shared
let delegate = WatcherApp()
app.delegate = delegate
app.run()
