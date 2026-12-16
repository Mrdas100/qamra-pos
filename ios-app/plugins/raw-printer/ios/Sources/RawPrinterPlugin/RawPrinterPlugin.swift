import Foundation
import Network
import Capacitor

/// Sends raw ESC/POS bytes to a network receipt printer (TCP, usually port 9100).
@objc(RawPrinterPlugin)
public class RawPrinterPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RawPrinterPlugin"
    public let jsName = "RawPrinter"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise)
    ]

    @objc func send(_ call: CAPPluginCall) {
        guard let host = call.getString("host"), !host.isEmpty else { call.reject("host is required"); return }
        let port = call.getInt("port") ?? 9100
        guard let b64 = call.getString("data"), let data = Data(base64Encoded: b64) else { call.reject("data must be base64"); return }
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(port)) else { call.reject("bad port"); return }

        let conn = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .tcp)
        let queue = DispatchQueue(label: "raw-printer")
        var finished = false
        let finish: (String?) -> Void = { err in
            queue.async {
                if finished { return }
                finished = true
                conn.cancel()
                if let err = err { call.reject(err) } else { call.resolve(["sent": data.count]) }
            }
        }
        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                conn.send(content: data, completion: .contentProcessed { error in
                    if let error = error { finish(error.localizedDescription); return }
                    // give the printer a moment to drain the buffer before closing
                    queue.asyncAfter(deadline: .now() + 0.4) { finish(nil) }
                })
            case .failed(let error):
                finish(error.localizedDescription)
            case .waiting(let error):
                finish("لا يمكن الوصول للطابعة: \(error.localizedDescription)")
            default:
                break
            }
        }
        conn.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 8) { finish("انتهت مهلة الاتصال بالطابعة") }
    }
}
