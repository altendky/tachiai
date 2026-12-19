import UIKit

/// THROWAWAY spike for #1841: a plain sheet with the probe's statuses. It
/// never reads the shared item; Done ends the request without returning one.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        let report = ShareSpikeProbe.run(side: .share)
        let lines = [
            "Tachiai share spike (#1841)",
            "Group container write/read: \(report.groupContainer)",
            "Keychain shared item write/read: \(report.keychainItem)",
            "App's file: \(report.otherFile)",
            "App's keychain item: \(report.otherKeychain)",
        ]

        let stack = UIStackView()
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        for line in lines {
            let label = UILabel()
            label.text = ShareSpikeProbe.redact(line, team: ShareSpikeProbe.teamIdentifier())
            label.numberOfLines = 0
            label.font = .preferredFont(forTextStyle: .body)
            stack.addArrangedSubview(label)
        }
        let done = UIButton(type: .system, primaryAction: UIAction(title: "Done") { [weak self] _ in
            self?.extensionContext?.completeRequest(returningItems: nil)
        })
        stack.addArrangedSubview(done)

        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
        ])
    }
}
