import Foundation

/// Files the web app hands over for the user (a saved song, an exported WAV). A web view cannot
/// download, so the page sends the file in base64 pieces and the app shows the share sheet for it.
final class FileShare {
    private struct Incoming {
        let url: URL
        let handle: FileHandle
    }

    private var incoming: [String: Incoming] = [:]
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("share", isDirectory: true)

    init() {
        // Whatever an earlier run left behind.
        try? FileManager.default.removeItem(at: folder)
    }

    /// A new file called `name`; the pieces follow under the same `id`.
    func begin(id: String, name: String) {
        discard(id: id)
        // Each file in a folder of its own, so that it can keep its name.
        let dir = folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let url = dir.appendingPathComponent(Self.safeName(name))
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            guard FileManager.default.createFile(atPath: url.path, contents: nil) else { return }
            incoming[id] = Incoming(url: url, handle: try FileHandle(forWritingTo: url))
        } catch {
            NSLog("SYRA: could not create %@: %@", url.path, String(describing: error))
        }
    }

    /// The next piece of the file, base64.
    func append(id: String, base64: String) {
        guard let file = incoming[id] else { return }
        guard let data = Data(base64Encoded: base64) else {
            discard(id: id)
            return
        }
        do {
            try file.handle.write(contentsOf: data)
        } catch {
            NSLog("SYRA: could not write %@: %@", file.url.path, String(describing: error))
            discard(id: id)
        }
    }

    /// The file is complete: where it is, or nil if it could not be written.
    func finish(id: String) -> URL? {
        guard let file = incoming.removeValue(forKey: id) else { return nil }
        do {
            try file.handle.close()
            return file.url
        } catch {
            Self.remove(file.url)
            return nil
        }
    }

    /// Delete a finished file (and its folder) once it has been shared.
    static func remove(_ url: URL) {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }

    private func discard(id: String) {
        guard let file = incoming.removeValue(forKey: id) else { return }
        try? file.handle.close()
        Self.remove(file.url)
    }

    /// `name` as a plain file name: no folders, nothing hidden, not empty.
    private static func safeName(_ name: String) -> String {
        var clean = name.components(separatedBy: CharacterSet(charactersIn: "/\\:\0")).joined(separator: "-")
        while clean.hasPrefix(".") { clean.removeFirst() }
        clean = String(clean.prefix(120))
        return clean.isEmpty ? "file" : clean
    }
}
