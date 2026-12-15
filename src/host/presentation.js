/**
 * Human-readable summaries for the model tools. Pure functions only.
 */
import { DeleteError, messageOf } from './core.js'

function formatAttachments(report) {
  if (!report) return 'not-scanned'
  const base = `removed=${report.removed}, keptReferenced=${report.keptReferenced}, keptFresh=${report.keptFresh}`
  const skipped = report.skipped ? ', skipped=incomplete-scan' : ''
  const failed = report.failures && report.failures.length > 0 ? `, failed=${report.failures.length}` : ''
  return `${base}${skipped}${failed}`
}

function formatSide(label, report) {
  const parts = [`${label}=${report.deleted}/${report.found}`]
  if (report.failed.length > 0) parts.push(`failed=${report.failed.length}`)
  if (report.skipped.length > 0) parts.push(`skipped=${report.skipped.length}`)
  if (!report.available) parts.push('service-unavailable')
  return parts.join(',')
}

function formatProjection(storage) {
  if (!storage.projStatus) return storage.projRemoved ? 'removed' : 'absent'
  return {
    removed: 'removed',
    absent: 'absent',
    failed: 'failed',
    unknown: 'unknown',
    partial: 'partially-removed',
  }[storage.projStatus] || storage.projStatus
}

/** Human summary: complete vs partial first, then each stage, then every failure. */
function formatDeleteReport(result) {
  // A visited-id repeat is a no-op, not a deleted session. In particular it has
  // not inspected live work or storage, so rendering the normal report would be
  // both structurally unsafe (no warnings before v2.4.1) and misleading.
  if (result.duplicate) {
    return `Skipped ${result.sessionId}: duplicate — already handled in this delete run; no further action taken.`
  }
  const status = result.complete ? 'complete' : `PARTIAL — ${result.failures.length} item(s) failed`
  const lines = [
    `Deleted ${result.sessionId}: ${status}.`,
    `Agent: matched=${result.agent.matched}, cancel=${result.agent.cancelRequested}, idle=${result.agent.idle}, scope=${result.agent.scope}${result.agent.idleError ? ` (${result.agent.idleError})` : ''}${result.agent.scopeError ? ` (${result.agent.scopeError})` : ''}`,
    `Session: flushed=${result.flushed}, detached=${result.detached}, lease=${result.session.lease}`,
    `Cascade: ${formatSide('subagents', result.cascade.subagents)}; ${formatSide('schedules', result.cascade.schedules)}; childSessions=${result.cascade.childSessions}`,
    `Storage: log=${result.storage.logRemoved ? 'removed' : 'absent'}${result.storage.logVerified ? '+verified' : ' (unverified)'}, projcache=${formatProjection(result.storage)}, workspace=${result.storage.workspaceRemoved ? 'cleared' : 'unchanged'}`,
    `Residue: spill=${result.residue.spillRemoved}, attachments=${formatAttachments(result.residue.attachments)}, emptyDirs=${result.residue.emptyDirsRemoved}`,
  ]
  if (result.jobs.killed > 0 || result.jobs.failed.length > 0) {
    lines.push(`Jobs: killed=${result.jobs.killed}, failed=${result.jobs.failed.length}`)
  }
  if (result.warnings.length > 0) lines.push(`Warnings: ${result.warnings.join(', ')}`)
  if (result.skipped.length > 0) {
    lines.push(`Skipped: ${result.skipped.map((entry) => `${entry.stage}${entry.id ? `(${entry.id})` : ''}=${entry.reason}`).join(', ')}`)
  }
  if (result.failures.length > 0) {
    lines.push('Failures (rerun the delete to retry them; data already removed cannot be restored):')
    for (const failure of result.failures) {
      lines.push(`- ${failure.stage}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
    }
  }
  return lines.join('\n')
}

/** A thrown delete never means "fully deleted": say where it stopped. */
function formatDeleteFailure(error) {
  const lines = [`Delete failed: ${messageOf(error)}`]
  if (error instanceof DeleteError) {
    if (typeof error.code === 'string') lines.push(`Code: ${error.code}`)
    const details = error.details
    if (details && typeof details === 'object') {
      if (details.stage) lines.push(`Stopped at: ${details.stage} — later steps did not run.`)
      if (details.agent) lines.push(`Agent: matched=${details.agent.matched}, idle=${details.agent.idle}, scope=${details.agent.scope}`)
      if (details.session && details.session.lease) lines.push(`Session lease: ${details.session.lease}`)
      if (details.cascade) {
        const children = Number(details.cascade.childSessions) || 0
        const tasks = details.cascade.schedules ? Number(details.cascade.schedules.deleted) || 0 : 0
        const childIds = Array.isArray(details.cascade.deletedChildIds) && details.cascade.deletedChildIds.length > 0
          ? ` (${details.cascade.deletedChildIds.join(', ')})`
          : ''
        lines.push(`Cascade before the failure: already removed childSessions=${children}${childIds}, schedules=${tasks}`)
      }
      if (Array.isArray(details.remaining) && details.remaining.length > 0) {
        lines.push(`Still on disk: ${details.remaining.join(', ')}`)
      }
      if (Array.isArray(details.failed) && details.failed.length > 0) {
        lines.push(`File errors: ${details.failed.map((entry) => `${entry.path || entry.id || '?'} (${entry.error})`).join(', ')}`)
      }
    }
  }
  return lines.join('\n')
}

function formatGcReport(result, dryRun) {
  if (result.skipped) return `Skipped: ${result.reason || 'nothing to sweep'}`
  const candidateProj = result.candidates.projRows.length
  const candidateAccounting = result.candidates.accounting.length
  const candidateDirs = result.candidates.emptyDirs.length
  const lines = [
    `${dryRun ? 'Dry run' : 'Applied'}: sessionDirs=${result.scan.sessionDirs}, checked=${result.candidates.checked}`,
    `Candidates: projRows=${candidateProj}, accounting=${candidateAccounting}, emptyDirs=${candidateDirs}`,
    `${dryRun ? 'Would remove' : 'Removed'}: projRows=${dryRun ? candidateProj : result.removed.projRows}, accounting=${dryRun ? candidateAccounting : result.removed.accounting}, emptyDirs=${dryRun ? candidateDirs : result.removed.emptyDirs}`,
  ]
  const attachments = result.candidates.attachments
  if (attachments) {
    const label = dryRun ? 'Attachment candidates' : 'Attachments'
    lines.push(`${label}: blobs=${attachments.blobs}, ${dryRun ? 'candidates' : 'removed'}=${dryRun ? attachments.candidates : attachments.removed}, keptFresh=${attachments.keptFresh}, emptyDirs=${attachments.emptyDirs}${attachments.skipped ? `, skipped=incomplete-scan (${attachments.reason || 'unknown'})` : ''}`)
  }
  if (result.incomplete) lines.push(`Incomplete: ${result.reason || 'part of the scan could not be verified; affected parts were skipped'}`)
  if (result.failures.length > 0) {
    lines.push('Failures:')
    for (const failure of result.failures) lines.push(`- ${failure.part}${failure.id ? ` ${failure.id}` : ''}: ${failure.error}`)
  }
  if (dryRun) lines.push('Run again with dryRun:false to apply.')
  return lines.join('\n')
}

export { formatDeleteReport }
export { formatDeleteFailure }
export { formatGcReport }
