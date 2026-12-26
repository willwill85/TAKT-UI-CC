import Cocoa
import WebKit
import SwiftTerm

/// Colours of the terminal; the page sends them whenever its theme changes ("setTheme")
struct TerminalTheme {
    var isDark = true
    var background: NSColor
    var foreground: NSColor
    var cursor: NSColor
    var ansi: [NSColor]?

    static let dark = TerminalTheme(
        background: NSColor(srgbRed: 0.051, green: 0.051, blue: 0.051, alpha: 1.0),
        foreground: NSColor(srgbRed: 0.925, green: 0.925, blue: 0.937, alpha: 1.0),
        cursor: NSColor(srgbRed: 0.957, green: 0.957, blue: 0.961, alpha: 1.0),
        ansi: nil
    )
}

extension NSColor {
    /// "#rrggbb"
    convenience init?(hex: String?) {
        guard let hex = hex, hex.count == 7, hex.hasPrefix("#"), let v = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        self.init(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1.0)
    }

    var terminalColor: SwiftTerm.Color {
        let c = usingColorSpace(.sRGB) ?? self
        func part(_ x: CGFloat) -> UInt16 { UInt16(max(0, min(1, x)) * 65535) }
        return SwiftTerm.Color(red: part(c.redComponent), green: part(c.greenComponent), blue: part(c.blueComponent))
    }
}

class FlippedContainerView: NSView {
    override var isFlipped: Bool { true }
}

class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, NSWindowDelegate {
    var window: NSWindow!
    var rootView: FlippedContainerView!
    var webView: WKWebView!
    var rectGeneration = 0
    var nativeTerminalContainer: NSView!
    var nativeTabs: [String: LocalProcessTerminalView] = [:]
    var activeTabId: String?
    var engineMode: String = "native"
    var theme = TerminalTheme.dark
    // Where the TAKT-UI-CC checkout lives. Written into Info.plist (TAKTRepoPath) by scripts/build-app.sh;
    // can be overridden at runtime with the TAKT_REPO environment variable.
    let repoPath: String = {
        if let env = ProcessInfo.processInfo.environment["TAKT_REPO"], !env.isEmpty { return env }
        if let plist = Bundle.main.object(forInfoDictionaryKey: "TAKTRepoPath") as? String, !plist.isEmpty { return plist }
        return FileManager.default.currentDirectoryPath
    }()
    var workbenchURLString: String {
        let port = ProcessInfo.processInfo.environment["TAKT_PORT"] ?? "3080"
        return "http://127.0.0.1:\(port)"
    }
    var launcherScriptPath: String { repoPath + "/server/native-ssh-session.sh" }
    var startScriptPath: String { repoPath + "/scripts/start.sh" }
    var retryTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = min(1520, screenFrame.width * 0.94)
        let height: CGFloat = min(940, screenFrame.height * 0.93)
        let rect = NSRect(
            x: screenFrame.origin.x + (screenFrame.width - width) / 2,
            y: screenFrame.origin.y + (screenFrame.height - height) / 2,
            width: width,
            height: height
        )

        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "TAKT-UI-CC"
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(srgbRed: 0.035, green: 0.039, blue: 0.051, alpha: 1.0)
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        window.delegate = self

        rootView = FlippedContainerView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        rootView.autoresizingMask = [.width, .height]
        window.contentView = rootView

        let userContent = WKUserContentController()
        let bootScript = WKUserScript(
            source: "window.__TAKT_NATIVE_TERM_AVAILABLE__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(bootScript)
        userContent.add(self, name: "taktNative")

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: rootView.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")

        nativeTerminalContainer = NSView(frame: NSRect(x: 276, y: 68, width: 700, height: 600))
        nativeTerminalContainer.wantsLayer = true
        nativeTerminalContainer.layer?.backgroundColor = NSColor(srgbRed: 0.039, green: 0.043, blue: 0.059, alpha: 1.0).cgColor
        nativeTerminalContainer.isHidden = true

        rootView.addSubview(webView)
        rootView.addSubview(nativeTerminalContainer)

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        loadWorkbenchURL()
        startBackgroundServicesAsync()
    }

    /// The view as a PNG data URL (nil when it is too small). cacheDisplay draws what the views draw
    /// themselves (the terminal text) but not the colours their layers paint, so those go underneath first.
    func snapshotDataURL(_ view: NSView) -> String? {
        guard view.bounds.width > 20, view.bounds.height > 20,
              let content = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: content)
        guard let out = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: content.pixelsWide, pixelsHigh: content.pixelsHigh,
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                         colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        // points, like the view: set before the context is made from it
        out.size = view.bounds.size
        guard let ctx = NSGraphicsContext(bitmapImageRep: out) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        if let bg = view.layer?.backgroundColor, let c = NSColor(cgColor: bg) { c.setFill(); view.bounds.fill() }
        for sub in view.subviews where !sub.isHidden {
            if let tv = sub as? TerminalView { tv.nativeBackgroundColor.setFill(); sub.frame.fill() }
        }
        content.draw(in: view.bounds)
        NSGraphicsContext.restoreGraphicsState()
        guard let data = out.representation(using: .png, properties: [:]) else { return nil }
        return "data:image/png;base64," + data.base64EncodedString()
    }

    // MARK: - WKScriptMessageHandler (JS <-> Native AppKit SwiftTerm Bridge)
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "taktNative",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }

        switch action {
        case "updateRect":
            let x = CGFloat((body["x"] as? NSNumber)?.doubleValue ?? 0)
            let y = CGFloat((body["y"] as? NSNumber)?.doubleValue ?? 0)
            let w = CGFloat((body["width"] as? NSNumber)?.doubleValue ?? 0)
            let h = CGFloat((body["height"] as? NSNumber)?.doubleValue ?? 0)
            let visible = (body["visible"] as? Bool) ?? false

            rectGeneration += 1
            if visible && engineMode == "native" && w > 20 && h > 20 {
                let targetFrame = NSRect(x: x, y: y, width: w, height: h)
                if nativeTerminalContainer.frame != targetFrame {
                    nativeTerminalContainer.frame = targetFrame
                }
                for (_, tv) in nativeTabs {
                    tv.frame = NSRect(x: 8, y: 6, width: max(20, w - 16), height: max(20, h - 12))
                }
                nativeTerminalContainer.isHidden = false
            } else if (body["freeze"] as? Bool) == true && !nativeTerminalContainer.isHidden,
                      let shot = snapshotDataURL(nativeTerminalContainer) {
                // A menu or dialog is about to cover the terminal: the page shows this picture in its place,
                // then the live view steps aside (unless something newer already moved it)
                let gen = rectGeneration
                webView.evaluateJavaScript("window.__taktNativeSnapshot && window.__taktNativeSnapshot('\(shot)')") { [weak self] _, _ in
                    guard let self = self, self.rectGeneration == gen else { return }
                    self.nativeTerminalContainer.isHidden = true
                }
            } else {
                nativeTerminalContainer.isHidden = true
            }

        case "activateTab":
            guard let tabId = body["tabId"] as? String else { return }
            let cwd = (body["cwd"] as? String) ?? "/root/work"
            let sshHost = (body["sshHost"] as? String) ?? ""
            activeTabId = tabId
            let termView = getOrCreateNativeTerminal(tabId: tabId, cwd: cwd, sshHost: sshHost)
            for (id, tv) in nativeTabs {
                tv.isHidden = (id != tabId)
            }
            if engineMode == "native" && !nativeTerminalContainer.isHidden {
                window.makeFirstResponder(termView)
            }

        case "sendInput":
            let tabId = (body["tabId"] as? String) ?? activeTabId ?? ""
            let text = (body["text"] as? String) ?? ""
            if let tv = nativeTabs[tabId], !text.isEmpty {
                let bytes = Array(text.utf8)
                tv.send(source: tv, data: bytes[...])
                // Only take keyboard focus when the terminal is actually on screen: in the
                // conversation view it is hidden and the web composer must keep receiving keys.
                if engineMode == "native" && !nativeTerminalContainer.isHidden && !tv.isHidden {
                    window.makeFirstResponder(tv)
                }
            }

        case "closeTab":
            guard let tabId = body["tabId"] as? String else { return }
            if let tv = nativeTabs.removeValue(forKey: tabId) {
                tv.terminate()
                tv.removeFromSuperview()
            }
            if activeTabId == tabId {
                activeTabId = nil
                nativeTerminalContainer.isHidden = true
            }

        case "setEngine":
            if let mode = body["mode"] as? String {
                engineMode = mode
                if mode != "native" {
                    nativeTerminalContainer.isHidden = true
                } else if let aid = activeTabId, let tv = nativeTabs[aid] {
                    nativeTerminalContainer.isHidden = false
                    window.makeFirstResponder(tv)
                }
            }

        case "setTheme":
            var next = TerminalTheme.dark
            next.isDark = (body["dark"] as? Bool) ?? true
            next.background = NSColor(hex: body["background"] as? String) ?? next.background
            next.foreground = NSColor(hex: body["foreground"] as? String) ?? next.foreground
            next.cursor = NSColor(hex: body["cursor"] as? String) ?? next.cursor
            let ansi = ((body["ansi"] as? [String]) ?? []).compactMap { NSColor(hex: $0) }
            next.ansi = ansi.count == 16 ? ansi : nil
            theme = next
            // "跟随系统" needs the page to see the system's own setting
            window.appearance = (body["followSystem"] as? Bool) == true ? nil : NSAppearance(named: next.isDark ? .darkAqua : .aqua)
            if let chrome = NSColor(hex: body["chrome"] as? String) { window.backgroundColor = chrome }
            nativeTerminalContainer.layer?.backgroundColor = next.background.cgColor
            for tv in nativeTabs.values { applyTheme(to: tv) }

        default:
            break
        }
    }

    func applyTheme(to tv: LocalProcessTerminalView) {
        tv.installColors(theme.ansi.map { $0.map(\.terminalColor) } ?? SwiftTerm.Color.terminalAppColors)
        tv.nativeBackgroundColor = theme.background
        tv.nativeForegroundColor = theme.foreground
        tv.caretColor = theme.cursor
        tv.caretTextColor = theme.background
        tv.selectedTextBackgroundColor = theme.isDark ? NSColor(white: 1.0, alpha: 0.20) : NSColor(white: 0.0, alpha: 0.14)
        // programs that asked are told (tmux passes it on), after the colours they will read back are in place
        tv.updateColorScheme(theme.isDark ? .dark : .light)
        tv.needsDisplay = true
    }

    func getOrCreateNativeTerminal(tabId: String, cwd: String, sshHost: String) -> LocalProcessTerminalView {
        if let existing = nativeTabs[tabId] {
            return existing
        }

        let bounds = nativeTerminalContainer.bounds
        let innerRect = NSRect(
            x: 8,
            y: 6,
            width: max(100, bounds.width - 16),
            height: max(80, bounds.height - 12)
        )

        let tv = LocalProcessTerminalView(frame: innerRect)
        tv.autoresizingMask = [.width, .height]

        applyTheme(to: tv)
        tv.font = NSFont(name: "JetBrains Mono", size: 13.0)
            ?? NSFont(name: "SF Mono", size: 13.0)
            ?? NSFont.monospacedSystemFont(ofSize: 13.0, weight: .regular)
        tv.optionAsMetaKey = true

        nativeTerminalContainer.addSubview(tv)
        nativeTabs[tabId] = tv

        var env = ProcessInfo.processInfo.environment
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = "en_US.UTF-8"
        env["LC_ALL"] = "en_US.UTF-8"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:" + (env["PATH"] ?? "")
        let envArray = env.map { "\($0.key)=\($0.value)" }

        let targetHost = sshHost
        tv.startProcess(
            executable: "/bin/bash",
            args: [launcherScriptPath, tabId, cwd, targetHost],
            environment: envArray,
            execName: "bash"
        )

        return tv
    }

    func startBackgroundServicesAsync() {
        let script = startScriptPath
        DispatchQueue.global(qos: .utility).async {
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/bin/bash")
            task.arguments = ["-c", "'\(script)' </dev/null >/tmp/takt-workbench-boot.log 2>&1 &"]
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:" + (env["PATH"] ?? "")
            task.environment = env
            try? task.run()
        }
    }

    @objc func loadWorkbenchURL() {
        guard let url = URL(string: workbenchURLString) else { return }
        var req = URLRequest(url: url)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 3.0
        webView.load(req)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        retryTimer?.invalidate()
        retryTimer = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        scheduleRetry()
    }

    func scheduleRetry() {
        retryTimer?.invalidate()
        retryTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: false) { [weak self] _ in
            self?.loadWorkbenchURL()
        }
    }

    @objc func reloadPage(_ sender: Any?) {
        loadWorkbenchURL()
    }

    @objc func toggleDocktermView(_ sender: Any?) {
        webView.evaluateJavaScript("if (window.toggleDocktermChatMode) window.toggleDocktermChatMode();", completionHandler: nil)
    }

    @objc func openInBrowser(_ sender: Any?) {
        if let url = URL(string: workbenchURLString) {
            NSWorkspace.shared.open(url)
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    // WKWebView shows nothing for alert()/confirm()/prompt() unless the host implements these;
    // without them confirm() silently returns false (e.g. "delete session" could never be confirmed).
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "好")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    // <input type="file"> (the "+" of the conversation box) opens nothing unless the host shows the panel
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.prompt = "添加"
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func setupMenus() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        appMenu.addItem(withTitle: "关于 TAKT-UI-CC", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "刷新工作台界面", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        appMenu.addItem(withTitle: "切换 DockTerm 对话/终端视图", action: #selector(toggleDocktermView(_:)), keyEquivalent: "e")
        appMenu.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser(_:)), keyEquivalent: "b")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隐藏窗口", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "退出 TAKT-UI-CC", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // Edit Menu
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenuItem.submenu = editMenu
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        // Window Menu
        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "窗口")
        windowMenuItem.submenu = windowMenu
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        NSApp.mainMenu = mainMenu
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
