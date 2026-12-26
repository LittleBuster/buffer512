import AppKit
import WebKit
import Darwin
import Security

// Running a viewer does not prove a connection to a VM. Check only application
// identities, including the executable name for clients launched by Homebrew.
@MainActor
private func viewerStatus() -> String {
    let identifiers: Set<String> = [
        "org.virt-manager.remote-viewer", "org.virt-manager.virt-viewer",
        "com.pawelwiecaszek.spiceclient"
    ]
    let names: Set<String> = [
        "remote viewer", "remote-viewer", "remoteviewer",
        "virt viewer", "virt-viewer", "virtviewer", "macos spice client"
    ]
    var readable = false
    for application in NSWorkspace.shared.runningApplications where !application.isTerminated {
        let identifier = application.bundleIdentifier?.lowercased()
        let name = application.localizedName?.lowercased()
        let executable = application.executableURL?.lastPathComponent.lowercased()
        if identifiers.contains(identifier ?? "") || names.contains(name ?? "") || names.contains(executable ?? "") {
            return "detected"
        }
        if identifier != nil || name != nil || executable != nil { readable = true }
    }
    return readable ? "not_seen" : "unknown"
}

private enum McpActivity {
    private struct Entry: Decodable {
        let id: String
        let start: Int64
        let end: Int64?
        let action: String
        let status: String
    }

    // Keep the directory open across validation and unlink. Never follow links
    // in the parent path or open another file named by the WebView.
    static func entries(clear: Bool) throws -> [[String: Any]] {
        let folder = NSHomeDirectory() + "/Library/Application Support/Clip512/Session"
        let directory = Darwin.open(folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        if directory < 0 && errno == ENOENT { return [] }
        guard directory >= 0 else { throw CocoaError(.fileReadNoPermission) }
        defer { Darwin.close(directory) }
        var info = stat()
        guard fstat(directory, &info) == 0, info.st_uid == geteuid(),
              info.st_mode & 0o077 == 0 else { throw CocoaError(.fileReadNoPermission) }
        let name = "activity.json"
        // Share the writer's short-lived lock for deletion so an in-flight
        // read/rename cannot restore the cleared entries. Reads are lock-free.
        let lock = name + ".lock"
        if clear && mkdirat(directory, lock, 0o700) != 0 { throw CocoaError(.fileWriteUnknown) }
        defer { if clear { unlinkat(directory, lock, AT_REMOVEDIR) } }
        let file = openat(directory, name, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        if file < 0 && errno == ENOENT { return [] }
        guard file >= 0 else { throw CocoaError(.fileReadNoPermission) }
        defer { Darwin.close(file) }
        guard fstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == geteuid(), info.st_mode & 0o077 == 0, info.st_nlink == 1
        else { throw CocoaError(.fileReadNoPermission) }
        if clear {
            guard unlinkat(directory, name, 0) == 0 || errno == ENOENT else { throw CocoaError(.fileWriteUnknown) }
            return []
        }
        let limit = 512 * 1024
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
        guard info.st_size <= limit, let data = try handle.read(upToCount: limit + 1), data.count <= limit
        else { throw CocoaError(.fileReadCorruptFile) }
        let items = try JSONDecoder().decode([Entry].self, from: data)
        return items.suffix(100).compactMap { item -> [String: Any]? in
            guard ["running", "done", "cancelled", "error"].contains(item.status),
                  item.start > 0, item.start < 8640000000000000 else { return nil }
            let end: Any = item.end.map { NSNumber(value: $0) as Any } ?? NSNull()
            return ["id": String(item.id.prefix(128)), "start": item.start, "end": end,
                    "action": String(item.action.prefix(160)), "status": item.status]
        }
    }
}

// Only the native process sees the secure field and the Keychain item. The
// GitHub token never travels through JavaScript in the WebView.
private enum ReleaseKey {
    static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "local.clip512.desktop.github",
         kSecAttrAccount as String: "LittleBuster/buffer512"]
    }

    static func read() -> String? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func save(_ token: String) -> Bool {
        let value = [kSecValueData as String: Data(token.utf8)]
        var item = query
        item[kSecValueData as String] = Data(token.utf8)
        item[kSecAttrLabel as String] = "Буфер 512 · GitHub Releases"
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecDuplicateItem {
            return SecItemUpdate(query as CFDictionary, value as CFDictionary) == errSecSuccess
        }
        return status == errSecSuccess
    }

    static func delete() -> Bool {
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}

/// The browser and the embedded Node.js runtime communicate over two private pipes.
/// Three MiB of text may expand sixfold when encoded as a string in a JSON line.
private let lineLimit = 24 * 1024 * 1024
@MainActor
final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private let title = "Буфер 512"
    private var window: NSWindow!
    private var web: WKWebView!
    private var child: Process?
    private var childInput: Pipe?
    private let writes = DispatchQueue(label: "clip512.node.stdin", qos: .userInitiated)
    private var receivedPage = false
    private var allowInitialLoad = false
    private var closing = false
    private var failed = false
    private var ready = false
    private let restoreKey = "rememberReleaseLogin"
    private let keychain = DispatchQueue(label: "clip512.keychain", qos: .userInitiated)
    private var loginSequence: Int?
    private var pendingSave: String?
    private var authGeneration = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        setMenu()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "clip")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.underPageBackgroundColor = .windowBackgroundColor
        web.isHidden = true

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 940, height: 720),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = title
        window.contentMinSize = NSSize(width: 680, height: 520)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("clip512-main")
        let view = window.contentView!
        let loading = NSTextField(labelWithString: "Запуск…")
        loading.textColor = .secondaryLabelColor
        loading.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loading)
        NSLayoutConstraint.activate([loading.centerXAnchor.constraint(equalTo: view.centerXAnchor),
                                     loading.centerYAnchor.constraint(equalTo: view.centerYAnchor)])
        web.frame = view.bounds
        web.autoresizingMask = [.width, .height]
        view.addSubview(web)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        launch()
    }

    private func setMenu() {
        let bar = NSMenu()
        func menu(_ label: String) -> NSMenu {
            let item = bar.addItem(withTitle: label, action: nil, keyEquivalent: "")
            let submenu = NSMenu(title: label)
            item.submenu = submenu
            return submenu
        }
        let app = menu(title)
        app.addItem(withTitle: "О программе «\(title)»", action: #selector(NSApp.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Скрыть «\(title)»", action: #selector(NSApp.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Завершить «\(title)»", action: #selector(NSApp.terminate(_:)), keyEquivalent: "q")
        let edit = menu("Правка")
        for (label, action, key) in [("Отменить", "undo:", "z"), ("Повторить", "redo:", "Z"),
                                     ("Вырезать", "cut:", "x"), ("Скопировать", "copy:", "c"),
                                     ("Вставить", "paste:", "v"), ("Выбрать всё", "selectAll:", "a")] {
            edit.addItem(withTitle: label, action: Selector(action), keyEquivalent: key)
        }
        let windows = menu("Окно")
        windows.addItem(withTitle: "Свернуть", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Закрыть", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }

    private func launch() {
        guard let executable = Bundle.main.executableURL,
              let script = Bundle.main.url(forResource: "clip512", withExtension: "cjs") else {
            fail("В комплекте приложения отсутствуют необходимые файлы.")
            return
        }
        let process = Process(), output = Pipe(), input = Pipe()
        process.executableURL = executable.deletingLastPathComponent().appendingPathComponent("node")
        process.arguments = [script.path, "--embedded"]
        process.currentDirectoryURL = script.deletingLastPathComponent()
        process.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(),
                               "TMPDIR": NSTemporaryDirectory(), "LANG": "en_US.UTF-8"]
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = input
        childInput = input
        child = process
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { self?.fail("Локальная служба завершилась. Запустите приложение повторно.") }
        }
        do { try process.run() }
        catch { fail("Не удалось запустить встроенный Node.js."); return }
        let pipe = output.fileHandleForReading
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var buffer = Data()
            while true {
                let part = autoreleasepool { pipe.availableData }
                if part.isEmpty { break }
                var start = part.startIndex
                while start < part.endIndex {
                    let end = part[start...].firstIndex(of: 10) ?? part.endIndex
                    if buffer.count + (end - start) > lineLimit {
                        DispatchQueue.main.async { self?.fail("Размер ответа превышает допустимый.") }
                        return
                    }
                    buffer.append(part[start..<end])
                    if end == part.endIndex { break }
                    let row = buffer
                    buffer = Data()
                    DispatchQueue.main.async { self?.deliver(row) }
                    start = end + 1
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            if self?.ready == false { self?.fail("Приложение не ответило за 20 секунд.") }
        }
    }

    private func deliver(_ row: Data) {
        guard !closing, !failed else { return }
        guard let message = try? JSONSerialization.jsonObject(with: row) as? [String: Any] else {
            fail("Встроенная служба вернула некорректный ответ.")
            return
        }
        if !receivedPage {
            guard let html = message["html"] as? String else {
                fail("Не удалось получить интерфейс приложения.")
                return
            }
            receivedPage = true
            allowInitialLoad = true
            web.loadHTMLString(html, baseURL: nil)
            return
        }
        guard let seq = message["seq"] as? Int else { return }
        if let update = message["update"] as? [String: Any] {
            var response: [String: Any] = ["seq": seq]
            if loginSequence == seq {
                loginSequence = nil
                defer { pendingSave = nil }
                if let token = pendingSave, let status = update["status"] as? String,
                   ["current", "available", "empty"].contains(status) {
                    let generation = authGeneration
                    // Sign-out can arrive while a Keychain write is in flight.
                    // Queue deletion behind it even if the save has not returned yet.
                    UserDefaults.standard.set(true, forKey: restoreKey)
                    keychain.async { [weak self] in
                        let saved = ReleaseKey.save(token)
                        DispatchQueue.main.async {
                            guard let self, self.authGeneration == generation else { return }
                            UserDefaults.standard.set(saved, forKey: self.restoreKey)
                            self.reply(["seq": 0, "remembered": saved, "nativeNotice": saved ? "" :
                                "Не удалось сохранить токен в Связке ключей. Вход действует до закрытия приложения."])
                        }
                    }
                } else if pendingSave != nil {
                    response["nativeNotice"] = "Токен не сохранён. Для автовхода повтори вход после успешного подключения."
                }
            }
            let fields = ["current", "status", "latest", "message", "authorized"]
            response["update"] = update.filter { fields.contains($0.key) }
            response["remembered"] = UserDefaults.standard.bool(forKey: restoreKey)
            reply(response)
            return
        }
        reply(message)
    }

    private func reply(_ message: [String: Any]) {
        guard !closing, !failed else { return }
        // Keep user text out of executable JavaScript, even for quotes and line separators.
        web.callAsyncJavaScript("window.clipReply(reply)", arguments: ["reply": message],
                                in: nil, in: .page) { [weak self] result in
            if case .failure = result { self?.fail("Не удалось передать ответ интерфейсу.") }
        }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard !closing, !failed, receivedPage, message.name == "clip",
              message.frameInfo.isMainFrame, message.webView === web,
              let text = message.body as? String else { return }
        guard text.utf8.count <= lineLimit, !text.utf8.contains(10), !text.utf8.contains(13) else {
            fail("Неверный размер или формат запроса.")
            return
        }
        guard let request = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let seq = request["seq"] as? Int, seq > 0,
              let action = request["action"] as? String else { return }
        switch action {
        case "mcpPath":
            reply(["seq": seq, "path": Bundle.main.executableURL?.path ?? "",
                   "viewer": viewerStatus(), "saved": ProjectVault.exists])
        case "forgetProject": forgetProject(seq)
        case "mcpLog", "clearMcpLog":
            do {
                let entries = try McpActivity.entries(clear: action == "clearMcpLog")
                reply(["seq": seq, "entries": entries])
            } catch {
                reply(["seq": seq, "error": true])
            }
        case "authorize": authorize(seq)
        case "signout": signOut(seq)
        case "openRelease":
            let url = URL(string: "https://github.com/LittleBuster/buffer512/releases/latest")!
            if NSWorkspace.shared.open(url) { reply(["seq": seq]) }
            else { reply(["seq": seq, "nativeNotice": "Не удалось открыть браузер."]) }
        case "updates", "updateState", "state", "test", "reset", "result", "clear", "cancel", "receive":
            send(seq, action)
        case "indexWatch": send(seq, action, watch: request["watch"] as? Bool ?? false)
        case "send", "copy": send(seq, action, request["text"] as? String)
        default: reply(["seq": seq, "error": "Неизвестная команда."])
        }
    }

    private func send(_ seq: Int, _ action: String, _ text: String? = nil, watch: Bool? = nil) {
        var obj: [String: Any] = ["seq": seq, "action": action]
        if let text { obj["text"] = text }
        if let watch { obj["watch"] = watch }
        guard let writer = childInput?.fileHandleForWriting,
              var data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes])
        else { return }
        data.append(10)
        writes.async { [weak self, data] in
            do { try writer.write(contentsOf: data) }
            catch { DispatchQueue.main.async { self?.fail("Связь со встроенным Node.js прервана.") } }
        }
    }

    private func forgetProject(_ seq: Int) {
        guard ProjectVault.exists else {
            reply(["seq": seq, "saved": false])
            return
        }
        let prompt = NSAlert()
        prompt.messageText = "Удалить сохранённый снимок с Mac?"
        prompt.informativeText = "Codex потеряет доступ к этой копии. Файлы на Ubuntu и временная сессия останутся без изменений."
        prompt.addButton(withTitle: "Отмена")
        prompt.addButton(withTitle: "Удалить снимок").hasDestructiveAction = true
        prompt.beginSheetModal(for: window) { [weak self] result in
            guard let self, !self.closing else { return }
            guard result == .alertSecondButtonReturn else {
                self.reply(["seq": seq, "saved": ProjectVault.exists])
                return
            }
            do {
                try ProjectVault.forget()
                self.reply(["seq": seq, "saved": ProjectVault.exists, "forgotten": true])
            } catch {
                self.reply(["seq": seq, "saved": ProjectVault.exists, "error": true])
            }
        }
    }

    private func authorize(_ seq: Int) {
        let prompt = NSAlert()
        prompt.messageText = "Проверка обновлений на GitHub"
        prompt.informativeText = "Введи fine-grained token только для LittleBuster/buffer512 с правом Contents — Read-only. Не вставляй токен в редактор кода."
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 29, width: 332, height: 24))
        field.placeholderString = "github_pat_…"
        field.focusRingType = .exterior
        let remember = NSButton(checkboxWithTitle: "Запомнить в Связке ключей", target: nil, action: nil)
        remember.sizeToFit()
        remember.state = .off
        let accessory = NSView(frame: NSRect(x: 0, y: 0, width: 332, height: 56))
        accessory.addSubview(field)
        accessory.addSubview(remember)
        prompt.accessoryView = accessory
        prompt.addButton(withTitle: "Войти")
        prompt.addButton(withTitle: "Отмена").keyEquivalent = "\u{1b}"
        prompt.window.initialFirstResponder = field
        prompt.beginSheetModal(for: window) { [weak self] result in
            guard let self else { return }
            defer { field.stringValue = "" }
            guard result == .alertFirstButtonReturn else { self.send(seq, "updateState"); return }
            let token = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard token.range(of: "^github_pat_[A-Za-z0-9_]{20,244}$", options: .regularExpression) != nil else {
                self.reply(["seq": seq, "nativeNotice": "Нужен fine-grained token GitHub с префиксом github_pat_."])
                return
            }
            self.authGeneration += 1
            self.loginSequence = seq
            self.pendingSave = remember.state == .on ? token : nil
            // Replacing an expired credential with a session-only login must
            // also prevent a future launch from reusing the old credential.
            self.forgetStoredLogin()
            self.send(seq, "updateLogin", token)
        }
    }

    private func signOut(_ seq: Int) {
        authGeneration += 1
        loginSequence = nil
        pendingSave = nil
        forgetStoredLogin()
        send(seq, "updateLogout")
    }

    private func forgetStoredLogin() {
        let saved = UserDefaults.standard.bool(forKey: restoreKey)
        UserDefaults.standard.removeObject(forKey: restoreKey)
        if saved {
            keychain.async { [weak self] in
                guard !ReleaseKey.delete() else { return }
                DispatchQueue.main.async {
                    self?.reply(["seq": 0, "nativeNotice": "Автовход отключён. Удали запись «Буфер 512 · GitHub Releases» в Связке ключей вручную."])
                }
            }
        }
    }

    private func restoreLogin() {
        guard UserDefaults.standard.bool(forKey: restoreKey) else { return }
        let generation = authGeneration
        keychain.async { [weak self] in
            let token = ReleaseKey.read()
            DispatchQueue.main.async {
                guard let self, self.authGeneration == generation, !self.closing else { return }
                if let token { self.send(0, "updateLogin", token) }
                else {
                    self.reply(["seq": 0, "nativeNotice": "Нет доступа к Связке ключей. Войди снова для проверки обновлений."])
                }
            }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let ok = allowInitialLoad && navigationAction.request.url?.absoluteString == "about:blank"
                 && navigationAction.targetFrame?.isMainFrame == true
        if ok { allowInitialLoad = false }
        decisionHandler(ok ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        ready = true
        webView.isHidden = false
        window.makeFirstResponder(webView)
        restoreLogin()
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail("Не удалось открыть интерфейс приложения.")
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("Ошибка загрузки интерфейса.")
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fail("Процесс интерфейса завершился.")
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "ОК")
        alert.runModal()
        completionHandler()
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "Продолжить")
        alert.addButton(withTitle: "Отмена").keyEquivalent = "\u{1b}"
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    private func stop() {
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "clip")
        if let writer = childInput?.fileHandleForWriting { writes.async { try? writer.close() } }
        childInput = nil
        guard let process = child, process.isRunning else { return }
        process.terminate()
        for _ in 0..<20 {
            if !process.isRunning { return }
            usleep(10000)
        }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
    private func fail(_ message: String) {
        guard !closing, !failed else { return }
        failed = true
        stop()
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "Закрыть")
        alert.runModal()
        NSApp.terminate(nil)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        closing = true
        stop()
    }
}

if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--project-vault" {
    ProjectVault.run(CommandLine.arguments[2])
    exit(0)
}

if CommandLine.arguments.dropFirst().elementsEqual(["--viewer-status"]) {
    let status = MainActor.assumeIsolated { viewerStatus() }
    print("{\"viewer\":\"\(status)\"}")
    exit(0)
}

// A stdio client owns this process. Replace it with the bundled runtime before
// creating NSApplication so no second window opens and cancellation reaches Node.
if CommandLine.arguments.dropFirst().first == "--mcp" {
    let flags: [String] = Array(CommandLine.arguments.dropFirst())
    guard flags.dropFirst().allSatisfy({ ["--snapshot-only", "--session-edits"].contains($0) }),
          Set(flags).count == flags.count else { exit(64) }
    guard let executable = Bundle.main.executableURL,
          let script = Bundle.main.url(forResource: "clip512", withExtension: "cjs") else { exit(1) }
    // Keep the String and C-string types explicit for Xcode 16 as well as newer SDKs.
    func cStrings(_ strings: [String]) -> [UnsafeMutablePointer<CChar>?] {
        var buffer: [UnsafeMutablePointer<CChar>?] = []
        for value in strings {
            guard let copy = value.withCString({ strdup($0) }) else { exit(1) }
            buffer.append(copy)
        }
        buffer.append(nil)
        return buffer
    }
    let node: String = executable.deletingLastPathComponent().appendingPathComponent("node").path
    let args = cStrings([node, script.path] + flags)
    let env = cStrings(["PATH=/usr/bin:/bin", "HOME=" + NSHomeDirectory(), "LANG=en_US.UTF-8", "BUFFER512_BUNDLE=1"])
    node.withCString { path in
        args.withUnsafeBufferPointer { argv in
            env.withUnsafeBufferPointer { envp in
                _ = execve(path, argv.baseAddress!, envp.baseAddress!)
            }
        }
    }
    perror("MCP")
    exit(1)
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = App()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    withExtendedLifetime(delegate) { application.run() }
}
