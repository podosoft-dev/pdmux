import CryptoKit
import Foundation
import NIOCore
import NIOPosix
import NIOSSH
import Synchronization

struct SSHEndpoint: Sendable {
    let host: String
    let port: Int
    let user: String

    init?(host: String, port: String, user: String) {
        let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = user.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
        guard !address.isEmpty, address.count <= 253, !user.isEmpty,
              address.unicodeScalars.allSatisfy({ !CharacterSet.whitespacesAndNewlines.contains($0) }),
              !address.contains("/"), !address.contains("@"),
              let port = Int(port), (1...65535).contains(port) else { return nil }
        self.host = address
        self.port = port
        self.user = user
    }

    var label: String { port == 22 ? host : "\(host):\(port)" }
    var trustKey: String { "ssh.host-key.\(host.lowercased()).\(port)" }
}

enum SSHAuthentication: Sendable {
    case password(String)
    case ed25519(Curve25519.Signing.PrivateKey)

    fileprivate var method: NIOSSHAvailableUserAuthenticationMethods {
        switch self {
        case .password: .password
        case .ed25519: .publicKey
        }
    }

    fileprivate var offer: NIOSSHUserAuthenticationOffer.Offer {
        switch self {
        case .password(let password): .password(.init(password: password))
        case .ed25519(let key): .privateKey(.init(privateKey: NIOSSHPrivateKey(ed25519Key: key)))
        }
    }
}

/// How far a connection has come, in order.
enum SSHStep: CaseIterable, Comparable {
    case connecting, hostKey, signIn, shell
}

/// Why a connection failed, as a kind. The errors of the libraries carry what the host sent, so none
/// of their text gets in here, and from here to the screen.
enum SSHFailure: Error, Equatable {
    case newHostKey(String)
    case hostKeyChanged(expected: String, presented: String)
    case unknownHost
    case refused
    case timedOut(SSHStep)
    case closed(SSHStep)
    case signInRejected
    /// The host takes another way to sign in than the one that was chosen.
    case signInMethodRejected
    case shellRejected
    case overloaded
    /// Any other error.
    case failed(SSHStep)
}

/// The app waited as long as it does for a host.
struct SSHDeadline: Error {}

extension SSHFailure {
    init(_ error: Error, during step: SSHStep) {
        switch error {
        case let failure as SSHFailure:
            self = failure
        case is SSHDeadline:
            self = .timedOut(step)
        case let error as NIOConnectionError:
            // One error for each address of the host. Without an address the name was not found.
            let failures = error.connectionErrors.map { SSHFailure($0.error, during: step) }
            if failures.isEmpty, error.dnsAError != nil || error.dnsAAAAError != nil {
                self = .unknownHost
            } else {
                self = failures.first { $0 != .failed(step) } ?? .failed(step)
            }
        case let error as IOError:
            switch error.errnoCode {
            case ECONNREFUSED: self = .refused
            case ETIMEDOUT: self = .timedOut(step)
            case ECONNRESET, ECONNABORTED, EPIPE, ENOTCONN: self = .closed(step)
            default: self = .failed(step)
            }
        case let error as ChannelError:
            switch error {
            case .connectTimeout: self = .timedOut(step)
            case .eof, .inputClosed, .outputClosed, .ioOnClosedChannel, .alreadyClosed: self = .closed(step)
            default: self = .failed(step)
            }
        case let error as NIOSSHError:
            switch error.type {
            case .tcpShutdown, .creatingChannelAfterClosure: self = .closed(step)
            case .channelSetupRejected: self = .shellRejected
            default: self = .failed(step)
            }
        default:
            self = .failed(step)
        }
    }
}

enum SSHEvent: Sendable {
    case ready
    case output(Data)
}

/// What one connection tells its terminal: events while it lasts, and once why it failed.
///
/// The failure is kept beside the stream because a stream loses what comes last: a full one drops it,
/// and a finished one ignores it.
final class SSHReport: Sendable {
    private struct State: Sendable {
        /// Nil once the shell is ready.
        var step: SSHStep? = .connecting
        var failure: SSHFailure?
        var isOver = false
    }

    private let state = Mutex(State())
    private let events: AsyncStream<SSHEvent>.Continuation

    init(events: AsyncStream<SSHEvent>.Continuation) { self.events = events }

    /// Nil while the connection lasts, and after a shell that ended.
    var failure: SSHFailure? { state.withLock { $0.failure } }

    /// Steps only go forward: a host may ask for its key to be checked again at any time.
    func reach(_ step: SSHStep) {
        state.withLock { state in
            if let current = state.step, current < step { state.step = step }
        }
    }

    func ready() {
        state.withLock { $0.step = nil }
        events.yield(.ready)
    }

    /// Returns false, and the connection is over, when the terminal has fallen too far behind.
    func output(_ bytes: Data) -> Bool {
        guard case .dropped = events.yield(.output(bytes)) else { return true }
        stop(SSHFailure.overloaded)
        return false
    }

    /// Ends the events. The first reason stands, since the ones after it are only the closing that it
    /// caused. Once the shell is ready, any end but the app's own refusal is how that shell ended.
    func stop(_ error: Error) {
        let isLast = state.withLock { state in
            if state.isOver || (state.step == nil && error is SSHDeadline) { return false }
            state.isOver = true
            state.failure = state.step.map { SSHFailure(error, during: $0) } ?? (error as? SSHFailure)
            return true
        }
        if isLast { events.finish() }
    }
}

struct SSHConnection {
    private let parent: Channel
    private let shell: Channel

    static func connect(
        to endpoint: SSHEndpoint,
        authentication: SSHAuthentication,
        knownKey: String?,
        columns: Int,
        rows: Int,
        report: SSHReport
    ) async throws -> SSHConnection {
        let hostKeys = SSHHostKeyValidator(expected: knownKey, report: report)
        let bootstrap = ClientBootstrap(group: MultiThreadedEventLoopGroup.singleton)
            .connectTimeout(.seconds(10))
            .channelInitializer { channel in
                channel.eventLoop.makeCompletedFuture {
                    let ssh = NIOSSHHandler(
                        role: .client(.init(
                            userAuthDelegate: SSHSignIn(user: endpoint.user, authentication: authentication),
                            serverAuthDelegate: hostKeys
                        )),
                        allocator: channel.allocator,
                        inboundChildChannelInitializer: nil
                    )
                    try channel.pipeline.syncOperations.addHandler(ssh)
                    try channel.pipeline.syncOperations.addHandler(SSHConnectionEvents(report: report))
                }
            }
        let parent = try await bootstrap.connect(host: endpoint.host, port: endpoint.port).get()
        // `NIOSSHHandler` keeps the end of the connection to itself.
        parent.closeFuture.whenComplete { _ in report.stop(ChannelError.eof) }
        let deadline = parent.eventLoop.scheduleTask(in: .seconds(15)) {
            report.stop(SSHDeadline())
            parent.close(promise: nil)
        }
        do {
            try Task.checkCancellation()
            let child: Channel = try await withTaskCancellationHandler {
                try await parent.eventLoop.flatSubmit { () -> EventLoopFuture<Channel> in
                    let handler: NIOSSHHandler
                    do { handler = try parent.pipeline.syncOperations.handler(type: NIOSSHHandler.self) }
                    catch { return parent.eventLoop.makeFailedFuture(error) }
                    let child = parent.eventLoop.makePromise(of: Channel.self)
                    handler.createChannel(child, channelType: .session) { channel, type in
                        guard type == .session else {
                            return channel.eventLoop.makeFailedFuture(SSHFailure.shellRejected)
                        }
                        return channel.eventLoop.makeCompletedFuture {
                            try channel.pipeline.syncOperations.addHandler(
                                SSHShellHandler(columns: columns, rows: rows, report: report)
                            )
                        }
                    }
                    return child.futureResult
                }.get()
            } onCancel: {
                parent.close(promise: nil)
            }
            deadline.cancel()
            return SSHConnection(parent: parent, shell: child)
        } catch {
            deadline.cancel()
            report.stop(error)
            parent.close(promise: nil)
            throw error
        }
    }

    func send(_ bytes: ArraySlice<UInt8>) {
        guard shell.isWritable else { close(); return }
        let buffer = shell.allocator.buffer(bytes: bytes)
        shell.writeAndFlush(SSHChannelData(type: .channel, data: .byteBuffer(buffer)), promise: nil)
    }

    func resize(columns: Int, rows: Int) {
        let request = SSHChannelRequestEvent.WindowChangeRequest(
            terminalCharacterWidth: columns, terminalRowHeight: rows,
            terminalPixelWidth: 0, terminalPixelHeight: 0
        )
        shell.triggerUserOutboundEvent(request, promise: nil)
    }

    func close() { parent.close(promise: nil) }
}

private struct SSHHostKeyValidator: NIOSSHClientServerAuthenticationDelegate {
    let expected: String?
    let report: SSHReport

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        let fields = String(openSSHPublicKey: hostKey).split(separator: " ")
        guard fields.count == 2, let blob = Data(base64Encoded: String(fields[1])) else {
            refuse(.failed(.hostKey), validationCompletePromise)
            return
        }
        let value = Data(SHA256.hash(data: blob)).base64EncodedString()
            .trimmingCharacters(in: CharacterSet(charactersIn: "="))
        let fingerprint = "SHA256:\(value)"
        if expected == fingerprint {
            report.reach(.signIn)
            validationCompletePromise.succeed(())
        } else if let expected {
            refuse(.hostKeyChanged(expected: expected, presented: fingerprint), validationCompletePromise)
        } else {
            refuse(.newHostKey(fingerprint), validationCompletePromise)
        }
    }

    private func refuse(_ failure: SSHFailure, _ validation: EventLoopPromise<Void>) {
        report.stop(failure)
        validation.fail(failure)
    }
}

/// Offers what the person chose, once. A host that asks again did not take it. `NIOSSHHandler` would
/// then wait for the host to hang up, so this fails instead of offering nothing.
private final class SSHSignIn: NIOSSHClientUserAuthenticationDelegate {
    private let method: NIOSSHAvailableUserAuthenticationMethods
    private var offer: NIOSSHUserAuthenticationOffer?

    init(user: String, authentication: SSHAuthentication) {
        method = authentication.method
        offer = .init(username: user, serviceName: "", offer: authentication.offer)
    }

    func nextAuthenticationType(
        availableMethods: NIOSSHAvailableUserAuthenticationMethods,
        nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>
    ) {
        guard availableMethods.contains(method) else {
            nextChallengePromise.fail(SSHFailure.signInMethodRejected)
            return
        }
        guard let offer else {
            nextChallengePromise.fail(SSHFailure.signInRejected)
            return
        }
        self.offer = nil
        nextChallengePromise.succeed(offer)
    }
}

private final class SSHConnectionEvents: ChannelInboundHandler {
    typealias InboundIn = ByteBuffer
    private let report: SSHReport

    init(report: SSHReport) { self.report = report }

    func channelActive(context: ChannelHandlerContext) {
        report.reach(.hostKey)
        context.fireChannelActive()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { report.reach(.shell) }
        context.fireUserInboundEventTriggered(event)
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        report.stop(error)
        context.close(promise: nil)
    }
}

private final class SSHShellHandler: ChannelInboundHandler {
    typealias InboundIn = SSHChannelData
    private enum Stage { case pty, shell, ready }

    private let columns: Int
    private let rows: Int
    private let report: SSHReport
    private var stage: Stage = .pty

    init(columns: Int, rows: Int, report: SSHReport) {
        self.columns = columns
        self.rows = rows
        self.report = report
    }

    func channelActive(context: ChannelHandlerContext) {
        let request = SSHChannelRequestEvent.PseudoTerminalRequest(
            wantReply: true, term: "xterm-256color", terminalCharacterWidth: columns,
            terminalRowHeight: rows, terminalPixelWidth: 0, terminalPixelHeight: 0,
            terminalModes: .init([:])
        )
        context.triggerUserOutboundEvent(request, promise: nil)
        context.fireChannelActive()
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        switch event {
        case is ChannelSuccessEvent:
            switch stage {
            case .pty:
                stage = .shell
                context.triggerUserOutboundEvent(SSHChannelRequestEvent.ShellRequest(wantReply: true), promise: nil)
            case .shell:
                stage = .ready
                report.ready()
            case .ready:
                break
            }
        case is ChannelFailureEvent:
            report.stop(SSHFailure.shellRejected)
            context.close(promise: nil)
        default:
            context.fireUserInboundEventTriggered(event)
        }
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        guard case .byteBuffer(let bytes) = unwrapInboundIn(data).data else { return }
        if !report.output(Data(bytes.readableBytesView)) { context.close(promise: nil) }
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        report.stop(error)
        context.close(promise: nil)
    }

    func channelInactive(context: ChannelHandlerContext) {
        report.stop(ChannelError.eof)
        context.fireChannelInactive()
    }
}
