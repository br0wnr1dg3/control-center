import SwiftUI

/// A team's recurring tasks in its settings: what each makes and when, pause and resume, and the email
/// exception, which only this app can turn on (the database refuses it from anywhere else).
struct RecurringSection: View {
    let team: Team
    var store = BoardStore.shared

    private var items: [RecurringTask] { store.recurring.filter { $0.teamId == team.id } }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if items.isEmpty {
                Text("None yet.").foregroundStyle(.tertiary)
            }
            ForEach(items) { RecurringRow(item: $0) }
        }
        .task(id: team.id) {
            while !Task.isCancelled {
                await store.loadRecurring(team: team.id)
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}

private struct RecurringRow: View {
    let item: RecurringTask
    var store = BoardStore.shared
    @State private var editingEmail = false
    @State private var confirmingDelete = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(item.active ? Color.green : Color.orange).frame(width: 8, height: 8)
                Text("R-\(item.id)").foregroundStyle(.secondary).monospacedDigit()
                Text(item.title).fontWeight(.medium).lineLimit(1).truncationMode(.tail)
                Spacer()
                Button(editingEmail ? "Close" : "Email…") { editingEmail.toggle() }
                    .help("Whether tasks made from this may send one email, from which inbox, to whom.")
                Button(item.active ? "Pause" : "Resume") { store.setRecurringActive(item, !item.active) }
                    .help(item.active ? "It makes no tasks until resumed." : "From its next occurrence; ones missed while paused aren't made.")
                Button { confirmingDelete = true } label: { Image(systemName: "trash") }
                    .help("Delete this recurring task")
                    .confirmationDialog("Delete this recurring task?", isPresented: $confirmingDelete) {
                        Button("Delete", role: .destructive) { store.deleteRecurring(item) }
                    } message: {
                        Text("Tasks it already made are kept.")
                    }
            }
            Text(summary).font(.caption).foregroundStyle(.secondary)
            if item.maySendEmail, let from = item.emailFrom {
                Label("Sends email from \(from) to \(item.emailTo.joined(separator: ", "))", systemImage: "paperplane")
                    .font(.caption)
                    .foregroundStyle(.purple)
            }
            if editingEmail {
                RecurringEmailForm(item: item) { editingEmail = false }
            }
        }
        .buttonStyle(.borderless)
        .padding(12)
        .background(Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
    }

    private var summary: String {
        var parts = [item.schedule, item.kind]
        if let project = item.project { parts.append(project) }
        if item.active, let next = item.nextAt { parts.append("next \(Self.format(next))") }
        if !item.active { parts.append("paused") }
        if let last = item.lastTaskId { parts.append("last made CC-\(last)") }
        return parts.joined(separator: " · ")
    }

    private static func format(_ iso: String) -> String {
        guard let date = ISO8601DateFormatter().date(from: iso) else { return iso }
        return date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute())
    }
}

private struct RecurringEmailForm: View {
    let item: RecurringTask
    let done: () -> Void
    var store = BoardStore.shared

    @State private var allowed = false
    @State private var from = ""
    @State private var to = ""
    @State private var saving = false
    @State private var error: String?

    private var recipients: [String] {
        to.split(whereSeparator: { $0 == "," || $0 == "\n" || $0 == " " })
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle("Tasks made from this may send one email each", isOn: $allowed)
                .toggleStyle(.checkbox)
            TextField("From: the AgentMail inbox it sends from", text: $from)
                .textFieldStyle(.roundedBorder)
            TextField("To: addresses it may send to, separated by commas", text: $to)
                .textFieldStyle(.roundedBorder)
            Text("The agent can send to these addresses and no others, from this inbox only, with the runner's send key. Everything else stays drafts-only.")
                .font(.caption)
                .foregroundStyle(.secondary)
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
            HStack {
                Button("Save", action: save)
                    .disabled(saving || (allowed && (from.trimmingCharacters(in: .whitespaces).isEmpty || recipients.isEmpty)))
                Button("Cancel", action: done)
            }
        }
        .buttonStyle(.automatic)
        .padding(10)
        .background(Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
        .onAppear {
            allowed = item.maySendEmail
            from = item.emailFrom ?? ""
            to = item.emailTo.joined(separator: ", ")
        }
    }

    private func save() {
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await store.saveRecurringEmail(item, allowed: allowed,
                                                   from: from.trimmingCharacters(in: .whitespaces), to: recipients)
                done()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
