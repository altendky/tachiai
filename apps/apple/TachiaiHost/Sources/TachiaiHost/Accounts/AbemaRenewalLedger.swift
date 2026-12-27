import Foundation
import TachiaiCore

/// Where the renewal plans are kept between runs of the app.
protocol AbemaRenewalLedgerStorage: Sendable {
    func read() async throws -> [AbemaRenewalJobRecord]
    func write(_ records: [AbemaRenewalJobRecord]) async throws
}

/// The plans in an encrypted record, the core's document byte for byte.
struct AbemaRenewalLedgerRecord: AbemaRenewalLedgerStorage {
    let records: RecordStore

    func read() async throws -> [AbemaRenewalJobRecord] {
        guard let document = try await records.read(.abemaRenewalJobs) else { return [] }
        return try abemaRenewalLedgerDecode(document: document)
    }

    func write(_ jobs: [AbemaRenewalJobRecord]) async throws {
        // The core refuses what would not read back.
        try await records.write(abemaRenewalLedgerEncode(records: jobs), to: .abemaRenewalJobs)
    }
}

/// ABEMA's renewal plans (Android's `AbemaRenewalJobLedger`, as desktop
/// ports it in `abema-renewal-ledger.ts`): one plan per provider instance
/// with a saved account, which the shared core's rules start, consume and
/// settle. Public scheduling metadata only: generation numbers, times,
/// attempt counts and dispositions, never a grant. It outlives the app, so
/// an attempt is counted once even across restarts.
///
/// Operations run one at a time. The first marks a plan that was running
/// when the app last stopped as interrupted. A failed read or write refuses
/// the ledger for the rest of this run: resetting it could repeat an
/// uncertain provider attempt.
@MainActor
final class AbemaRenewalLedger {
    struct Refused: Error {}

    private let storage: any AbemaRenewalLedgerStorage
    private var jobs: [AbemaRenewalJobRecord]?
    private var refused = false
    /// An operation runs; the others wait their turn.
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(storage: any AbemaRenewalLedgerStorage) {
        self.storage = storage
    }

    /// Runs `work` after the operations before it.
    private func run<T>(_ work: ([AbemaRenewalJobRecord]) async throws -> T) async throws -> T {
        while busy { await withCheckedContinuation { waiting.append($0) } }
        busy = true
        defer {
            busy = false
            if !waiting.isEmpty { waiting.removeFirst().resume() }
        }
        if refused { throw Refused() }
        if jobs == nil {
            do {
                let loaded = try await storage.read()
                // A plan that was running when the app stopped was
                // interrupted (the core's rule).
                let recovered = loaded.map { job in
                    guard job.plan.disposition == .running else { return job }
                    return AbemaRenewalJobRecord(
                        instance: job.instance, schedule: job.schedule, jobId: job.jobId, plan: abemaRenewalRecovered(plan: job.plan))
                }
                if recovered != loaded { try await storage.write(recovered) }
                jobs = recovered
            } catch {
                refused = true
                throw error
            }
        }
        return try await work(jobs ?? [])
    }

    private func commit(_ next: [AbemaRenewalJobRecord]) async throws {
        do {
            try await storage.write(next)
            jobs = next
        } catch {
            refused = true
            throw error
        }
    }

    /// Puts `plan` in place of the instance's, or removes it. An instance
    /// stored for the first time gets a fresh schedule and the lowest free
    /// job number, which it keeps while it has a plan.
    private func replace(_ current: [AbemaRenewalJobRecord], _ instance: String, _ plan: AbemaRenewalPlan?) async throws {
        var next = current.filter { $0.instance != instance }
        if let plan {
            if let kept = current.first(where: { $0.instance == instance }) {
                next.append(AbemaRenewalJobRecord(instance: instance, schedule: kept.schedule, jobId: kept.jobId, plan: plan))
            } else {
                let used = Set(current.map(\.jobId))
                var jobId = abemaRenewalLedgerLimits().firstJobId
                while used.contains(jobId) { jobId += 1 }
                next.append(
                    AbemaRenewalJobRecord(instance: instance, schedule: UUID().uuidString.lowercased(), jobId: jobId, plan: plan))
            }
        }
        try await commit(next)
    }

    /// The instance's plan; only after an operation has loaded the ledger.
    func plan(_ instance: String) -> AbemaRenewalPlan? { jobs?.first { $0.instance == instance }?.plan }

    func instances() async throws -> [String] { try await run { $0.map(\.instance) } }

    /// The instance's current grant generation, or nil without a grant.
    @discardableResult
    func reconcile(_ instance: String, _ generation: AbemaGrantGeneration?) async throws -> AbemaRenewalPlan? {
        try await run { jobs in
            let prior = jobs.first { $0.instance == instance }?.plan
            switch abemaRenewalReconcile(plan: prior, generation: generation) {
            case .kept: return prior
            case .removed:
                if prior != nil { try await replace(jobs, instance, nil) }
                return nil
            case .rescheduled(let plan), .started(let plan):
                if prior == nil, jobs.count >= Int(abemaRenewalLedgerLimits().jobs) { throw Refused() }
                try await replace(jobs, instance, plan)
                return plan
            }
        }
    }

    /// Records one provider attempt before it starts; nil when the plan
    /// admits none.
    func consume(_ instance: String, _ generation: AbemaGrantGeneration, wallMs: Int64) async throws -> AbemaRenewalAttempt? {
        try await run { jobs in
            guard let plan = jobs.first(where: { $0.instance == instance })?.plan,
                let consumed = abemaRenewalConsume(plan: plan, generation: generation, wallMs: wallMs)
            else { return nil }
            try await replace(jobs, instance, consumed.plan)
            return consumed.attempt
        }
    }

    func settle(
        _ instance: String, _ attempt: AbemaRenewalAttempt, _ disposition: AbemaRenewalDisposition, wallMs: Int64, retrySafe: Bool
    ) async throws {
        try await run { jobs in
            guard let plan = jobs.first(where: { $0.instance == instance })?.plan,
                let settled = abemaRenewalSettle(
                    plan: plan, attempt: attempt, disposition: disposition, wallMs: wallMs, retrySafe: retrySafe)
            else { return }
            try await replace(jobs, instance, settled.plan)
        }
    }

    /// A waiting plan that can no longer run (for example, its attempt was
    /// refused).
    func postpone(_ instance: String, _ disposition: AbemaRenewalDisposition) async throws {
        try await run { jobs in
            guard let plan = jobs.first(where: { $0.instance == instance })?.plan,
                let deferred = abemaRenewalDefer(plan: plan, disposition: disposition)
            else { return }
            try await replace(jobs, instance, deferred)
        }
    }
}

extension AbemaRenewalPlan {
    /// Waiting to run: due, or to be retried.
    var pending: Bool { disposition == .due || disposition == .retry }
}
