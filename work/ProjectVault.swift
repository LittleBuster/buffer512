import Foundation
import Security
import CryptoKit
import Darwin

// The GUI only checks for the file and requests deletion. JSON and key material
// stay out of the web view, argv, environment, journal and error messages.
enum ProjectVault {
    enum Failure: Error { case unavailable }

    protocol Keys {
        func read() throws -> SymmetricKey?
        func add(_ key: SymmetricKey) throws
        func remove() throws
    }

    // Ad-hoc builds have no access-group entitlement. Use a generic password in
    // the local file-based default Keychain, never the synchronizable keychain.
    private struct LoginKeys: Keys {
        private func attributes(adding: Bool = false) throws -> [String: Any] {
            var chain: SecKeychain?
            var status: SecKeychainStatus = 0
            guard SecKeychainCopyDefault(&chain) == errSecSuccess, let chain,
                  SecKeychainGetStatus(chain, &status) == errSecSuccess,
                  status & SecKeychainStatus(kSecUnlockStateStatus) != 0
            else { throw Failure.unavailable }
            var item: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: "local.clip512.desktop.project-vault",
                kSecAttrAccount as String: "project.b512",
                kSecAttrSynchronizable as String: false
            ]
            if adding { item[kSecUseKeychain as String] = chain }
            else { item[kSecMatchSearchList as String] = [chain] }
            return item
        }

        func read() throws -> SymmetricKey? {
            var q = try attributes()
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &result)
            if status == errSecItemNotFound { return nil }
            guard status == errSecSuccess, let bytes = result as? Data, bytes.count == 32
            else { throw Failure.unavailable }
            return SymmetricKey(data: bytes)
        }

        func add(_ key: SymmetricKey) throws {
            var q = try attributes(adding: true)
            q[kSecAttrLabel as String] = "Буфер 512 · Подборка исходников"
            q[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
            guard SecItemAdd(q as CFDictionary, nil) == errSecSuccess else { throw Failure.unavailable }
        }

        func remove() throws {
            let q = try attributes()
            let status = SecItemDelete(q as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
        }
    }

    struct Store {
        let home: String
        let keys: Keys
        private let name = "project.b512"
        private let header = Data("B512P1".utf8)
        private let limit = 200_000

        // Every path component is opened relative to its verified parent. No
        // directory is ever created by load, exists or forget.
        private func directory(create: Bool) throws -> Int32? {
            let flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW
            var fd = open(home, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY)
            guard fd >= 0 else { throw Failure.unavailable }
            defer { if fd >= 0 { close(fd) } }
            func check(_ fd: Int32, session: Bool) throws {
                var info = stat()
                guard fstat(fd, &info) == 0, info.st_uid == geteuid(),
                      info.st_mode & 0o022 == 0, !session || info.st_mode & 0o7777 == 0o700
                else { throw Failure.unavailable }
            }
            try check(fd, session: false)
            for part in ["Library", "Application Support", "Clip512", "Session"] {
                var child = openat(fd, part, flags)
                if child < 0 && errno == ENOENT {
                    guard create else { return nil }
                    guard mkdirat(fd, part, 0o700) == 0 || errno == EEXIST else { throw Failure.unavailable }
                    child = openat(fd, part, flags)
                }
                guard child >= 0 else { throw Failure.unavailable }
                close(fd)
                fd = child
                try check(fd, session: part == "Session")
            }
            let result = fd
            fd = -1
            return result
        }

        private func valid(_ info: stat) -> Bool {
            info.st_mode & S_IFMT == S_IFREG && info.st_nlink == 1 &&
            info.st_uid == geteuid() && info.st_mode & 0o7777 == 0o600
        }

        private func file(in dir: Int32) throws -> stat? {
            var info = stat()
            if fstatat(dir, name, &info, AT_SYMLINK_NOFOLLOW) != 0 {
                guard errno == ENOENT else { throw Failure.unavailable }
                return nil
            }
            guard valid(info) else { throw Failure.unavailable }
            return info
        }

        var exists: Bool {
            guard let dir = try? directory(create: false) else { return false }
            defer { close(dir) }
            return (try? file(in: dir)) != nil
        }

        private func checkJSON(_ data: Data) throws {
            guard !data.isEmpty, data.count <= limit, !data.contains(0),
                  String(data: data, encoding: .utf8) != nil,
                  (try? JSONSerialization.jsonObject(with: data)) != nil
            else { throw Failure.unavailable }
        }

        private func read(_ source: FileHandle, maximum: Int) throws -> Data {
            var result = Data()
            while let chunk = try source.read(upToCount: maximum + 1 - result.count), !chunk.isEmpty {
                result.append(chunk)
                guard result.count <= maximum else { throw Failure.unavailable }
            }
            return result
        }

        func save(_ data: Data) throws {
            try checkJSON(data)
            guard let dir = try directory(create: true) else { throw Failure.unavailable }
            defer { close(dir) }
            guard flock(dir, LOCK_EX | LOCK_NB) == 0 else { throw Failure.unavailable }
            let previous = try file(in: dir)
            let stored = try keys.read()
            guard stored != nil || previous == nil else { throw Failure.unavailable }
            let key = stored ?? SymmetricKey(size: .bits256)
            guard key.bitCount == 256,
                  let sealed = try AES.GCM.seal(data, using: key, authenticating: header).combined
            else { throw Failure.unavailable }

            let temp = ".project-" + UUID().uuidString
            let fd = openat(dir, temp, O_WRONLY | O_CLOEXEC | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
            guard fd >= 0 else { throw Failure.unavailable }
            defer { close(fd); unlinkat(dir, temp, 0) }
            var info = stat()
            guard fstat(fd, &info) == 0, valid(info) else { throw Failure.unavailable }
            let output = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            try output.write(contentsOf: header + sealed)
            try output.synchronize()
            if stored == nil { try keys.add(key) }
            do {
                guard try file(in: dir)?.st_ino == previous?.st_ino, renameat(dir, temp, dir, name) == 0
                else { throw Failure.unavailable }
            } catch {
                if stored == nil { try? keys.remove() }
                throw error
            }
        }

        func load() throws -> Data? {
            guard let dir = try directory(create: false) else { return nil }
            defer { close(dir) }
            guard flock(dir, LOCK_SH | LOCK_NB) == 0 else { throw Failure.unavailable }
            guard let previous = try file(in: dir) else { return nil }
            let fd = openat(dir, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else { throw Failure.unavailable }
            defer { close(fd) }
            var info = stat()
            // Default GCM nonce and tag are 12 and 16 bytes.
            let maximum = limit + header.count + 28
            guard fstat(fd, &info) == 0, valid(info), info.st_ino == previous.st_ino,
                  info.st_dev == previous.st_dev, info.st_size <= maximum
            else { throw Failure.unavailable }
            let input = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            let raw = try read(input, maximum: maximum)
            guard raw.starts(with: header), let key = try keys.read(), key.bitCount == 256
            else { throw Failure.unavailable }
            let box = try AES.GCM.SealedBox(combined: raw.dropFirst(header.count))
            let data = try AES.GCM.open(box, using: key, authenticating: header)
            try checkJSON(data)
            return data
        }

        func forget() throws {
            guard let dir = try directory(create: false) else { return }
            defer { close(dir) }
            guard flock(dir, LOCK_EX | LOCK_NB) == 0 else { throw Failure.unavailable }
            guard let previous = try file(in: dir) else { return }
            try keys.remove()
            guard try file(in: dir)?.st_ino == previous.st_ino, unlinkat(dir, name, 0) == 0
            else { throw Failure.unavailable }
        }

        func command(_ op: String, input: FileHandle, output: FileHandle) throws {
            switch op {
            case "save": try save(read(input, maximum: limit))
            case "load": try output.write(contentsOf: load() ?? Data("null".utf8))
            case "forget": try forget()
            default: throw Failure.unavailable
            }
        }
    }

    private static var current: Store { Store(home: NSHomeDirectory(), keys: LoginKeys()) }
    static var exists: Bool { current.exists }
    static func forget() throws { try current.forget() }
    static func run(_ op: String) {
        do { try current.command(op, input: .standardInput, output: .standardOutput) }
        catch { exit(1) }
    }
}
