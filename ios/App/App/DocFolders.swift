// Plain Office's folders in the Files app.
//
// "local"  = On My iPhone › Plain Office: the app's Documents folder, shown in
//            Files because Info.plist sets UIFileSharingEnabled and
//            LSSupportsOpeningDocumentsInPlace.
// "icloud" = iCloud Drive › Plain Office: the app's own iCloud container when
//            the app is signed with the iCloud entitlement (App.entitlements,
//            needs a paid Apple developer account). Sideloaded copies can't
//            have that, so the person can instead pick (or make) a folder in
//            iCloud Drive once; the app keeps a bookmark to it.
//
// Paths are relative to the location's root ("" is the root, "Work/Notes.docx").

import UIKit
import Capacitor
import UniformTypeIdentifiers

public class DocFoldersPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "DocFoldersPlugin"
    public let jsName = "DocFolders"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "linkFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unlinkFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "mkdir", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    private static let bookmarkKey = "PlainOfficeICloudFolderBookmark"
    private let queue = DispatchQueue(label: "org.plainoffice.folders", qos: .userInitiated)
    private var pendingLink: CAPPluginCall?
    private var containerChecked = false
    private var container: URL?

    // ---------- Where things are ----------

    private var localRoot: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    }

    /// The app's own iCloud Drive folder, or nil when the app isn't signed for iCloud
    /// or the person isn't signed in to iCloud. Must not run on the main thread.
    private func iCloudContainer() -> URL? {
        if !containerChecked {
            containerChecked = true
            if let base = FileManager.default.url(forUbiquityContainerIdentifier: nil) {
                let docs = base.appendingPathComponent("Documents", isDirectory: true)
                try? FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
                container = docs
            }
        }
        return container
    }

    /// The folder the person picked in iCloud Drive, if any. The caller must stop
    /// accessing it when done (see `withRoot`).
    private func linkedFolder() -> URL? {
        guard let data = UserDefaults.standard.data(forKey: Self.bookmarkKey) else { return nil }
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else { return nil }
        if stale, url.startAccessingSecurityScopedResource() {
            if let fresh = try? url.bookmarkData() { UserDefaults.standard.set(fresh, forKey: Self.bookmarkKey) }
            url.stopAccessingSecurityScopedResource()
        }
        return url
    }

    /// Runs `body` with the root folder of a location, off the main thread.
    private func withRoot(_ call: CAPPluginCall, _ body: @escaping (URL) throws -> Void) {
        let location = call.getString("location") ?? "local"
        queue.async {
            var root: URL?
            var scoped = false
            if location == "icloud" {
                if let container = self.iCloudContainer() {
                    root = container
                } else if let linked = self.linkedFolder() {
                    scoped = linked.startAccessingSecurityScopedResource()
                    root = linked
                }
            } else {
                root = self.localRoot
            }
            defer { if scoped { root?.stopAccessingSecurityScopedResource() } }
            guard let root else {
                call.reject("iCloud Drive isn't set up for Plain Office yet", "NO_ICLOUD")
                return
            }
            do {
                try body(root)
            } catch {
                call.reject(error.localizedDescription, "IO_ERROR", error)
            }
        }
    }

    /// Resolves a relative path inside `root`, refusing anything that would leave it.
    private func resolve(_ root: URL, _ path: String?) throws -> URL {
        let clean = (path ?? "").split(separator: "/").filter { !$0.isEmpty && $0 != "." }
        if clean.contains("..") { throw FolderError.badPath }
        return clean.reduce(root) { $0.appendingPathComponent(String($1)) }
    }

    enum FolderError: LocalizedError {
        case badPath, missing
        var errorDescription: String? {
            switch self {
            case .badPath: return "That file name isn't allowed"
            case .missing: return "That file is no longer there"
            }
        }
    }

    // ---------- Calls from the page ----------

    @objc func status(_ call: CAPPluginCall) {
        queue.async {
            var icloud = "none"
            var name = ""
            if self.iCloudContainer() != nil {
                icloud = "container"
                name = "Plain Office"
            } else if let linked = self.linkedFolder() {
                icloud = "linked"
                name = linked.lastPathComponent
            }
            call.resolve(["local": true, "icloud": icloud, "icloudName": name])
        }
    }

    // Lets the person choose (or make) a folder in iCloud Drive for Plain Office.
    @objc func linkFolder(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.pendingLink == nil, let top = self.topViewController() else {
                call.reject("Can't show the folder picker right now")
                return
            }
            self.pendingLink = call
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
            picker.delegate = self
            picker.allowsMultipleSelection = false
            top.present(picker, animated: true)
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pendingLink else { return }
        pendingLink = nil
        guard let url = urls.first else { return call.resolve(["linked": false]) }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            let bookmark = try url.bookmarkData()
            UserDefaults.standard.set(bookmark, forKey: Self.bookmarkKey)
            call.resolve(["linked": true, "name": url.lastPathComponent])
        } catch {
            call.reject("Couldn't remember that folder", "IO_ERROR", error)
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        pendingLink?.resolve(["linked": false])
        pendingLink = nil
    }

    @objc func unlinkFolder(_ call: CAPPluginCall) {
        UserDefaults.standard.removeObject(forKey: Self.bookmarkKey)
        call.resolve()
    }

    @objc func list(_ call: CAPPluginCall) {
        withRoot(call) { root in
            let folder = try self.resolve(root, call.getString("path"))
            let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .ubiquitousItemDownloadingStatusKey]
            var urls: [URL] = []
            var failure: Error?
            NSFileCoordinator().coordinate(readingItemAt: folder, options: [], error: nil) { url in
                do {
                    urls = try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: keys, options: [])
                } catch { failure = error }
            }
            if let failure { throw failure }
            var items: [[String: Any]] = []
            for url in urls {
                var name = url.lastPathComponent
                var downloaded = true
                // Older iCloud Drive keeps files that aren't downloaded as ".Name.ext.icloud".
                if name.hasPrefix("."), name.hasSuffix(".icloud") {
                    name = String(name.dropFirst().dropLast(".icloud".count))
                    downloaded = false
                } else if name.hasPrefix(".") {
                    continue
                }
                let values = try? url.resourceValues(forKeys: Set(keys))
                if let status = values?.ubiquitousItemDownloadingStatus, status == .notDownloaded { downloaded = false }
                let relative = [call.getString("path") ?? "", name].filter { !$0.isEmpty }.joined(separator: "/")
                items.append([
                    "name": name,
                    "path": relative,
                    "folder": values?.isDirectory ?? false,
                    "size": values?.fileSize ?? 0,
                    "modified": (values?.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000,
                    "downloaded": downloaded,
                ])
            }
            call.resolve(["items": items])
        }
    }

    @objc func read(_ call: CAPPluginCall) {
        withRoot(call) { root in
            let file = try self.resolve(root, call.getString("path"))
            // Ask iCloud for it first if it's only in the cloud; the coordinated read waits for it.
            try? FileManager.default.startDownloadingUbiquitousItem(at: file)
            var data: Data?
            var failure: Error?
            var coordError: NSError?
            NSFileCoordinator().coordinate(readingItemAt: file, options: [], error: &coordError) { url in
                do { data = try Data(contentsOf: url) } catch { failure = error }
            }
            if let error = failure ?? coordError { throw error }
            guard let data else { throw FolderError.missing }
            call.resolve(["data": data.base64EncodedString()])
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        withRoot(call) { root in
            let file = try self.resolve(root, call.getString("path"))
            guard let b64 = call.getString("data"), let data = Data(base64Encoded: b64) else { throw FolderError.badPath }
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            var failure: Error?
            var coordError: NSError?
            NSFileCoordinator().coordinate(writingItemAt: file, options: .forReplacing, error: &coordError) { url in
                do { try data.write(to: url, options: .atomic) } catch { failure = error }
            }
            if let error = failure ?? coordError { throw error }
            call.resolve(["path": call.getString("path") ?? ""])
        }
    }

    @objc func mkdir(_ call: CAPPluginCall) {
        withRoot(call) { root in
            let folder = try self.resolve(root, call.getString("path"))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            call.resolve()
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        withRoot(call) { root in
            let item = try self.resolve(root, call.getString("path"))
            guard item.standardizedFileURL != root.standardizedFileURL else { throw FolderError.badPath }
            var failure: Error?
            var coordError: NSError?
            NSFileCoordinator().coordinate(writingItemAt: item, options: .forDeleting, error: &coordError) { url in
                do { try FileManager.default.removeItem(at: url) } catch { failure = error }
            }
            if let error = failure ?? coordError { throw error }
            call.resolve()
        }
    }

    private func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var top = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}
