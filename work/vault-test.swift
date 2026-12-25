import Foundation
import CryptoKit
import Darwin

// This test uses a one-off directory and an in-memory key implementation.
// It never invokes ProjectVault.run, .exists or .forget on the real profile.
final class TestKeys: ProjectVault.Keys {
    var key: SymmetricKey?
    var reads = 0, adds = 0, removals = 0
    var locked = false, rejectAdd = false
    func read() throws -> SymmetricKey? {
        reads += 1
        if locked { throw ProjectVault.Failure.unavailable }
        return key
    }
    func add(_ value: SymmetricKey) throws {
        if locked || rejectAdd || key != nil { throw ProjectVault.Failure.unavailable }
        adds += 1
        key = value
    }
    func remove() throws {
        if locked { throw ProjectVault.Failure.unavailable }
        removals += 1
        key = nil
    }
}

func check(_ condition: @autoclosure () throws -> Bool, line: Int = #line) throws {
    if try !condition() { fatalError("vault assertion at line \(line)") }
}

func rejects(_ action: () throws -> Void, line: Int = #line) {
    do { try action() } catch { return }
    fatalError("vault accepted an invalid operation at line \(line)")
}

func permissions(_ url: URL) throws -> Int {
    try FileManager.default.attributesOfItem(atPath: url.path)[.posixPermissions] as? Int ?? -1
}

func test() throws {
    let fm = FileManager.default
    let home = fm.temporaryDirectory.resolvingSymlinksInPath()
        .appendingPathComponent("clip512-vault-" + UUID().uuidString)
    try fm.createDirectory(at: home, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? fm.removeItem(at: home) }
    let parent = home.appendingPathComponent("Library/Application Support/Clip512")
    let session = parent.appendingPathComponent("Session")
    let file = session.appendingPathComponent("project.b512")
    let journal = session.appendingPathComponent("activity.json")
    let sample = Data(#"[["main.c","// Пример 🧪\n"]]"#.utf8)
    let keys = TestKeys()
    // Darwin's /var may be an alias of /private/var. The vault forbids links.
    guard let canonical = realpath(home.path, nil) else { throw ProjectVault.Failure.unavailable }
    defer { free(canonical) }
    let store = ProjectVault.Store(home: String(cString: canonical), keys: keys)
    func command(_ op: String, _ input: Data = Data()) throws -> Data {
        let source = Pipe(), target = Pipe()
        try source.fileHandleForWriting.write(contentsOf: input)
        try source.fileHandleForWriting.close()
        try store.command(op, input: source.fileHandleForReading, output: target.fileHandleForWriting)
        try target.fileHandleForWriting.close()
        return try target.fileHandleForReading.readToEnd() ?? Data()
    }

    try check(!store.exists)
    try check(try command("load") == Data("null".utf8))
    try check(try command("forget").isEmpty)
    rejects { _ = try command("other") }
    for bad in [Data(), Data("null".utf8), Data("{".utf8), Data([0xff]), Data("[1]\0".utf8)] {
        rejects { _ = try command("save", bad) }
    }
    try check(!fm.fileExists(atPath: parent.path) && keys.reads == 0 && keys.adds == 0)

    keys.rejectAdd = true
    rejects { try store.save(sample) }
    try check(!store.exists && keys.key == nil)
    try check(try fm.contentsOfDirectory(atPath: session.path).isEmpty)
    keys.rejectAdd = false
    try check(try command("save", sample).isEmpty)
    try check(store.exists && keys.key?.bitCount == 256 && keys.adds == 1)
    try check(try permissions(session) == 0o700)
    try check(try permissions(file) == 0o600)
    try check(try command("load") == sample)
    let initial = try Data(contentsOf: file)
    try check(initial.range(of: sample) == nil)
    try store.save(sample)
    let sealed = try Data(contentsOf: file)
    try check(initial != sealed && keys.adds == 1)
    try check(try fm.contentsOfDirectory(atPath: session.path) == ["project.b512"])
    try Data("[]".utf8).write(to: journal)
    keys.locked = true
    rejects { try store.save(Data("[]".utf8)) }
    rejects { _ = try store.load() }
    rejects { try store.forget() }
    try check(try Data(contentsOf: file) == sealed)
    keys.locked = false
    let savedKey = keys.key
    keys.key = nil
    rejects { _ = try store.load() }
    rejects { try store.save(sample) }
    try check(keys.adds == 1)
    keys.key = SymmetricKey(size: .bits256)
    rejects { _ = try store.load() }
    keys.key = savedKey
    for i in [0, sealed.count / 2, sealed.count - 1] {
        var changed = sealed
        changed[i] ^= 1
        try changed.write(to: file)
        rejects { _ = try store.load() }
    }
    try Data(sealed.dropLast()).write(to: file)
    rejects { _ = try store.load() }
    try sample.write(to: file)
    rejects { _ = try store.load() }
    try sealed.write(to: file)
    try check(try store.load() == sample)

    let exact = Data(("[\"" + String(repeating: "x", count: 199_996) + "\"]").utf8)
    try check(exact.count == 200_000)
    try store.save(exact)
    try check(try store.load() == exact)
    rejects { try store.save(exact + Data(" ".utf8)) }
    try check(try store.load() == exact)
    try store.save(sample)

    func rejectsUnsafe() throws {
        try check(!store.exists)
        rejects { _ = try store.load() }
        rejects { try store.save(sample) }
        rejects { try store.forget() }
        try check(keys.removals == 0)
    }
    for (url, unsafe, good) in [(file,0o644,0o600), (session,0o755,0o700), (parent,0o777,0o700)] {
        try fm.setAttributes([.posixPermissions: unsafe], ofItemAtPath: url.path)
        try rejectsUnsafe()
        try fm.setAttributes([.posixPermissions: good], ofItemAtPath: url.path)
    }
    let link = home.appendingPathComponent("hard-link")
    try fm.linkItem(at: file, to: link)
    try rejectsUnsafe()
    try fm.removeItem(at: link)
    for url in [file,session,parent] {
        let original = home.appendingPathComponent("moved")
        try fm.moveItem(at: url, to: original)
        try fm.createSymbolicLink(at: url, withDestinationURL: original)
        try rejectsUnsafe()
        try fm.removeItem(at: url)
        try fm.moveItem(at: original, to: url)
    }
    try check(try store.load() == sample)
    try check(try command("forget").isEmpty)
    try check(keys.removals == 1 && keys.key == nil && !store.exists)
    try check(try fm.contentsOfDirectory(atPath: session.path) == ["activity.json"])
    try check(try Data(contentsOf: journal) == Data("[]".utf8))
    try check(try command("load") == Data("null".utf8))
}

try test()
print("Project vault OK: local round trip, bounds, locked keys, authentication, permissions, links and cleanup.")
