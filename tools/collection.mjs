import { createHash } from 'node:crypto';
import { loadRecords } from './records.mjs';

/**
 * 馆藏登记、拆并审批、借调台账与旧引用解释的核心模型。
 *
 * 约定：
 * - 标签编号只在 (issuer, series) 划定的编号空间内有效；服务内部一律使用
 *   label 记录标识，对外接受 { issuer, series, tag } 限定号。
 * - 并件 / 拆件都只是待审结论，只有 activate 会生成新的目录版本。
 * - 目录版本是不可变快照；旧引文按印刷日期落到当时有效的版本上。
 * - 借出按标签登记交付与归还；拆并后发现的范围变化不会抹掉已发生的交付。
 */

const EPOCH = '1970-01-01T00:00:00.000Z';

export const ROLE = Object.freeze({
    CATALOGER: 'cataloger',
    PRESERVATION: 'preservation',
    DONATION: 'donation-officer',
    LIBRARIAN: 'librarian',
    STAFF: 'staff',
    ADMIN: 'admin',
    READER: 'reader'
});

const STAFF_ROLES = new Set([
    ROLE.CATALOGER,
    ROLE.PRESERVATION,
    ROLE.DONATION,
    ROLE.LIBRARIAN,
    ROLE.STAFF,
    ROLE.ADMIN
]);

const PROPOSAL_ROLES = new Set([ROLE.CATALOGER, ROLE.STAFF, ROLE.ADMIN]);
const LOAN_ROLES = new Set([ROLE.LIBRARIAN, ROLE.STAFF, ROLE.ADMIN, ROLE.CATALOGER]);

export function clauseUsable(clause) {
    return clause != null && Array.isArray(clause.purposes) && clause.purposes.length > 0;
}

export class CollectionError extends Error {
    constructor(code, message, { status = 409, details } = {}) {
        super(message);
        this.name = 'CollectionError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

function fail(code, message, status = 409, details) {
    throw new CollectionError(code, message, { status, details });
}

function nowIso(now) {
    const value = now();
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) fail('invalid-clock', '无法解析当前时间', 500);
    return date.toISOString();
}

function clone(value) {
    return structuredClone(value);
}

function unique(values) {
    return [...new Set(values)];
}

function sameActor(a, b) {
    if (a == null || b == null) return a === b;
    if (typeof a !== 'object' || typeof b !== 'object') return a === b;
    return a.id === b.id && a.role === b.role;
}

function text(value, field, { required = true } = {}) {
    if (value == null || value === '') {
        if (required) fail('invalid-input', `缺少字段 ${field}`, 400);
        return undefined;
    }
    if (typeof value !== 'string') fail('invalid-input', `${field} 必须是字符串`, 400);
    return value;
}

function listOf(value, field, { required = false } = {}) {
    if (value == null) {
        if (required) fail('invalid-input', `缺少字段 ${field}`, 400);
        return [];
    }
    if (!Array.isArray(value)) fail('invalid-input', `${field} 必须是数组`, 400);
    return value;
}

function normalizeIssuerSeries(issuer, series, tag) {
    if (issuer == null || series == null || tag == null) return null;
    return `${String(issuer)}\u0000${String(series)}\u0000${String(tag)}`;
}

function unitIdFor(labels) {
    const digest = createHash('sha256')
        .update([...labels].sort().join('\u0000'))
        .digest('hex')
        .slice(0, 12);
    return `u-${digest}`;
}

function datePart(value) {
    return typeof value === 'string' ? value.slice(0, 10) : '';
}

function parseMoment(value) {
    if (value == null || value === '') return null;
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
}

export class Collection {
    constructor(streams, { now = () => new Date() } = {}) {
        this.now = now;
        this.labels = new Map();
        this.labelsByNumber = new Map();
        this.receipts = new Map();
        this.receiptsByLabel = new Map();
        this.receiptsByIdentity = new Map();
        this.clauses = new Map();
        this.citations = new Map();
        this.evidence = new Map();

        this.units = new Map();
        this.unitArchive = new Map();
        this.membership = new Map();
        this.versions = [];

        this.proposals = new Map();
        this.proposalCounter = 0;
        this.loans = new Map();
        this.events = [];
        this.eventCounter = 0;
        this.revision = 0;
        this.anomalies = [];

        this._ingest(streams);
    }

    // ---------------------------------------------------------------- ingest

    _rows(streams, name) {
        return streams.get(name)?.records ?? [];
    }

    _ingest(streams) {
        if (!streams || typeof streams.get !== 'function') {
            fail('invalid-input', '缺少来源资料', 500);
        }
        for (const row of this._rows(streams, 'labels')) {
            const label = clone(row);
            this.labels.set(label.id, label);
            const key = normalizeIssuerSeries(label.issuer, label.series, label.tag);
            if (this.labelsByNumber.has(key)) {
                this.anomalies.push({
                    kind: 'duplicate-qualified-number',
                    key,
                    labels: [this.labelsByNumber.get(key).id, label.id]
                });
            } else if (key) {
                this.labelsByNumber.set(key, label);
            }
        }
        for (const row of this._rows(streams, 'clauses')) this.clauses.set(row.id, clone(row));
        for (const row of this._rows(streams, 'receipts')) {
            const receipt = clone(row);
            this.receipts.set(receipt.id, receipt);
            for (const labelId of receipt.labels ?? []) {
                if (!this.receiptsByLabel.has(labelId)) this.receiptsByLabel.set(labelId, []);
                this.receiptsByLabel.get(labelId).push(receipt);
                const key = `${receipt.donation}\u0000${labelId}`;
                if (this.receiptsByIdentity.has(key)) {
                    this.anomalies.push({ kind: 'duplicate-receipt-identity', key, receipts: [this.receiptsByIdentity.get(key).id, receipt.id] });
                } else {
                    this.receiptsByIdentity.set(key, receipt);
                }
            }
        }
        for (const row of this._rows(streams, 'citations')) this.citations.set(row.id, clone(row));
        for (const row of this._rows(streams, 'label-evidence')) this.evidence.set(row.id, clone(row));

        this._buildInitialUnits();
        this._replaySlips(this._rows(streams, 'loan-slips'));
    }

    _buildInitialUnits() {
        const at = EPOCH;
        for (const id of this.labels.keys()) {
            const unit = this._composeUnit([id], {
                status: 'confirmed',
                createdVersion: 0,
                provenance: { kind: 'initial' }
            });
            if (this.units.has(unit.id)) {
                this.anomalies.push({ kind: 'unit-id-collision', unit: unit.id, at });
                continue;
            }
            this.units.set(unit.id, unit);
            this.unitArchive.set(unit.id, clone(unit));
            this.membership.set(id, unit.id);
        }
        /* 初始快照代表已存在的馆藏，时间取最早，早于任何接收与借调记录。 */
        this.versions.push({
            version: 0,
            at: EPOCH,
            reason: 'initial',
            kind: 'initial',
            proposalId: null,
            units: this._snapshotUnits()
        });
    }

    _receiptsOf(labelId) {
        return this.receiptsByLabel.get(labelId) ?? [];
    }

    _clausesOf(labelId) {
        return unique(this._receiptsOf(labelId).map(receipt => receipt.clause))
            .filter(id => this.clauses.has(id));
    }

    _isLabelPublic(labelId) {
        const receipts = this._receiptsOf(labelId);
        if (receipts.length === 0) return false;
        return receipts.every(receipt => {
            const clause = this.clauses.get(receipt.clause);
            return clause != null && clause.public === true;
        });
    }

    _composeUnit(labels, { status, createdVersion, provenance }) {
        const ids = unique(labels).sort();
        const receipts = unique(ids.flatMap(id => this._receiptsOf(id).map(receipt => receipt.id)));
        const clauses = unique(ids.flatMap(id => this._clausesOf(id)));
        const donations = unique(ids.flatMap(id => this._receiptsOf(id).map(receipt => receipt.donation)));
        const holders = unique(ids.flatMap(id => this._receiptsOf(id).map(receipt => receipt.holder)));
        const publicLabels = ids.every(id => this._isLabelPublic(id));
        return {
            id: unitIdFor(ids),
            labels: ids,
            status,
            public: status === 'confirmed' && publicLabels,
            receipts,
            clauses,
            donations,
            holders,
            createdVersion,
            provenance
        };
    }

    _snapshotUnits() {
        return [...this.units.values()]
            .map(unit => clone(unit))
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    _seedMoment(slip, index) {
        const receipt = this.receipts.get(slip.receipt);
        const raw = slip.at;
        if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw)) {
            const time = parseMoment(raw);
            if (time != null) return new Date(time).toISOString();
        }
        const day = datePart(receipt?.recordedAt);
        if (typeof raw === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(raw) && day) {
            const clock = raw.length === 5 ? `${raw}:00` : raw;
            const offset = receipt?.recordedAt?.match(/([+-]\d{2}:\d{2})$/)?.[1] ?? '+08:00';
            const time = parseMoment(`${day}T${clock}${offset}`);
            if (time != null) return new Date(time).toISOString();
        }
        const fallback = parseMoment(receipt?.recordedAt);
        if (fallback != null) return new Date(fallback + index * 1000).toISOString();
        return EPOCH;
    }

    _replaySlips(slips) {
        const index = new Map();
        slips.forEach((slip, order) => {
            const reference = typeof slip.reference === 'string' ? slip.reference : null;
            if (!reference) {
                this.anomalies.push({ kind: 'slip-without-reference', slip: slip.id });
                return;
            }
            const at = this._seedMoment(slip, order);
            const receipt = this.receipts.get(slip.receipt);
            const labels = [];
            for (const ref of listOf(slip.labels, 'labels')) {
                const labelId = this._labelIdFromStore(ref);
                if (!labelId) {
                    this.anomalies.push({ kind: 'slip-label-unknown', slip: slip.id, label: ref });
                    continue;
                }
                labels.push(labelId);
            }

            if (slip.kind === 'issued') {
                let loan = this.loans.get(reference);
                if (!loan) {
                    loan = this._blankLoan({
                        reference,
                        receipt: slip.receipt,
                        purpose: slip.purpose,
                        requestedAt: at,
                        requestedBy: 'initial-ledger'
                    });
                    this.loans.set(reference, loan);
                }
                const expanded = this._expandLabelsToUnits(labels);
                loan.scope.labels = unique([...loan.scope.labels, ...expanded.labels]);
                loan.scope.units = this._scopeUnits(loan.scope.labels);
                loan.outstanding = unique([...loan.outstanding, ...expanded.labels]);
                loan.deliveredAt = at;
                loan.deliveredBy = 'initial-ledger';
                loan.status = 'delivered';
                loan.clauseSnapshot = this._clauseSnapshotFor(loan.scope.labels);
                this._addEvent({
                    at,
                    action: 'loan-delivered',
                    reference,
                    labels: expanded.labels,
                    by: 'initial-ledger',
                    sourceSlip: slip.id
                });
                if (receipt == null) {
                    this.anomalies.push({ kind: 'loan-receipt-unknown', reference });
                }
            } else if (slip.kind === 'returned') {
                const loan = this.loans.get(reference);
                if (!loan) {
                    this.anomalies.push({ kind: 'return-without-delivery', reference, slip: slip.id });
                    return;
                }
                const returned = [];
                for (const labelId of labels) {
                    const atIndex = loan.outstanding.indexOf(labelId);
                    if (atIndex === -1) {
                        this.anomalies.push({
                            kind: 'return-not-outstanding',
                            reference,
                            label: labelId,
                            slip: slip.id
                        });
                        continue;
                    }
                    loan.outstanding.splice(atIndex, 1);
                    returned.push(labelId);
                }
                if (returned.length > 0) {
                    loan.returns.push({ at, by: 'initial-ledger', labels: returned, sourceSlip: slip.id });
                }
                loan.status = loan.outstanding.length === 0 ? 'returned' : 'partially-returned';
                this._addEvent({
                    at,
                    action: 'loan-returned',
                    reference,
                    labels: returned,
                    by: 'initial-ledger',
                    sourceSlip: slip.id
                });
            } else if (slip.kind === 'requested') {
                if (this.loans.has(reference)) {
                    this.anomalies.push({ kind: 'duplicate-loan-reference', reference, slip: slip.id });
                    return;
                }
                const loan = this._blankLoan({
                    reference,
                    receipt: slip.receipt,
                    purpose: slip.purpose,
                    requestedAt: at,
                    requestedBy: 'initial-ledger',
                    labels
                });
                loan.scope.units = this._scopeUnits(labels);
                this.loans.set(reference, loan);
                this._refreshRequest(loan);
                this._addEvent({
                    at,
                    action: 'loan-requested',
                    reference,
                    labels,
                    by: 'initial-ledger',
                    sourceSlip: slip.id
                });
            } else {
                this.anomalies.push({ kind: 'unknown-slip-kind', slip: slip.id, kindValue: slip.kind });
            }
        });
        for (const loan of this.loans.values()) this._describeLoanAvailability(loan);
    }

    // ----------------------------------------------------------- lookups

    _labelIdFromStore(ref) {
        if (this.labels.has(ref)) return ref;
        if (ref && typeof ref === 'object') {
            const key = normalizeIssuerSeries(ref.issuer, ref.series, ref.tag);
            return key && this.labelsByNumber.get(key)?.id;
        }
        return undefined;
    }

    _resolveLabelRefs(refs) {
        const resolved = [];
        for (const ref of refs) {
            const id = this._labelIdFromStore(ref);
            if (!id) {
                const detail = ref && typeof ref === 'object'
                    ? { ...ref, reason: 'unknown-in-issuer-series' }
                    : { ref, reason: 'unknown-label' };
                fail('unknown-label', '编号在该颁发方与序列范围内不存在', 422, { unresolved: [detail] });
            }
            resolved.push(id);
        }
        return unique(resolved);
    }

    _expandLabelsToUnits(labelIds) {
        const units = unique(labelIds.map(id => this.membership.get(id)).filter(Boolean));
        const labels = unique(units.flatMap(id => this.units.get(id)?.labels ?? []));
        return { labels: unique([...labels, ...labelIds]), units };
    }

    _scopeUnits(labels) {
        return unique(labels.map(id => this.membership.get(id)).filter(Boolean)).sort();
    }

    _clauseSnapshotFor(labels) {
        return unique(labels.flatMap(id => this._clausesOf(id))).map(id => {
            const clause = this.clauses.get(id);
            return { id, public: clause.public, purposes: [...clause.purposes], legalReview: clause.legalReview };
        });
    }

    // ------------------------------------------------------------- events

    /* 供服务的 If-Match 使用：任何已落地的改动都会推进一次。 */
    _bump() {
        this.revision += 1;
    }

    _addEvent(event) {
        this.eventCounter += 1;
        this._bump();
        this.events.push({ seq: this.eventCounter, ...event });
        return this.events[this.events.length - 1];
    }

    // ------------------------------------------------------------ version

    _commitVersion({ reason, kind, actor, proposalId = null, details }) {
        const version = {
            version: this.versions.length,
            at: nowIso(this.now),
            reason,
            kind,
            actor,
            proposalId,
            details: details ?? null,
            units: this._snapshotUnits()
        };
        this.versions.push(version);
        return version;
    }

    _currentVersion() {
        return this.versions[this.versions.length - 1];
    }

    versionAt(timestamp) {
        const time = parseMoment(timestamp);
        if (time == null) fail('invalid-input', '时间无法解析', 400);
        let chosen = this.versions[0];
        for (const version of this.versions) {
            if (parseMoment(version.at) <= time) chosen = version;
        }
        return chosen;
    }

    _unitAsOf(unitId, time) {
        const version = this.versionAt(time);
        const unit = version.units.find(candidate => candidate.id === unitId);
        if (unit) return { unit, version };
        const archived = this.unitArchive.get(unitId);
        return archived ? { unit: archived, version } : { unit: null, version };
    }

    // ---------------------------------------------------- catalog surface

    _publicUnit(unit) {
        if (!unit || unit.status !== 'confirmed' || !unit.public) return null;
        const labels = unit.labels.filter(id => this._isLabelPublic(id));
        return {
            unit: unit.id,
            catalogId: this._catalogId(unit.id),
            labels,
            description: labels.map(id => this._describeLabel(id))
        };
    }

    _catalogId(unitId) {
        const unit = this.unitArchive.get(unitId) ?? this.units.get(unitId);
        const version = unit?.createdVersion;
        return `cat-${String(version ?? 0).padStart(3, '0')}-${unitId.slice(2)}`;
    }

    _describeLabel(id, { staff = false } = {}) {
        const label = this.labels.get(id);
        const receipt = this._receiptsOf(id)[0];
        const view = {
            label: id,
            issuer: label.issuer,
            series: label.series,
            tag: label.tag,
            part: label.part
        };
        if (staff) view.holder = receipt?.holder ?? null;
        return view;
    }

    // ------------------------------------------------------------- loans

    _blankLoan({ reference, receipt, purpose, requestedAt, requestedBy, labels = [] }) {
        return {
            reference,
            receipt: receipt ?? null,
            purpose: purpose ?? null,
            status: 'requested',
            requestedAt,
            requestedBy,
            deliveredAt: null,
            deliveredBy: null,
            scope: { labels: unique(labels), units: [] },
            outstanding: [],
            returns: [],
            holds: [],
            clauseSnapshot: [],
            purposeAllowed: null,
            availability: null
        };
    }

    _purposeCheck(purpose, clauseIds) {
        const blockers = [];
        const allowedBy = [];
        for (const id of clauseIds) {
            const clause = this.clauses.get(id);
            if (!clause) continue;
            if (clause.legalReview === true) {
                blockers.push({ clause: id, reason: 'legal-review-pending' });
            } else if (!clause.purposes.includes(purpose)) {
                blockers.push({ clause: id, reason: 'purpose-not-permitted' });
            } else {
                allowedBy.push(id);
            }
        }
        return {
            allowed: clauseIds.length > 0 && blockers.length === 0,
            purpose,
            allowedBy,
            blockers
        };
    }

    _promotedScope(freshLabels, inheritedLabels) {
        const inherited = new Set(inheritedLabels);
        return unique(freshLabels).map(id => {
            const unit = this.units.get(this.membership.get(id));
            if (unit?.status === 'confirmed' || inherited.has(id)) return id;
            fail('unverified-piece', '实物尚未核对到保管单元，不能作为交付范围', 409, {
                labels: [id],
                unverifiedUnits: unique([unit?.id].filter(Boolean)),
                alternatives: unit?.labels ?? []
            });
        });
    }

    _registeredDelivery(reference) {
        const loan = this.loans.get(reference);
        return loan && ['delivered', 'partially-returned'].includes(loan.status) ? loan : null;
    }

    _refreshRequest(loan) {
        if (!['requested', 'approved', 'blocked'].includes(loan.status)) return;
        if (loan.deliveredAt) return;
        const check = this._purposeCheck(loan.purpose, unique(loan.scope.labels.flatMap(id => this._clausesOf(id))));
        loan.purposeAllowed = check;
        const parked = loan.scope.labels.filter(id => this._isParkedLabel(id));
        loan.holds = [];
        if (!check.allowed) loan.holds.push(...check.blockers.map(blocker => ({ ...blocker, labels: loan.scope.labels })));
        if (parked.length > 0) {
            loan.holds.push({
                kind: 'unverified-piece',
                message: '部分实物尚未核对到保管单元，不能办理；已知部分仍可单独办理',
                labels: parked,
                units: this._scopeUnits(parked)
            });
        }
        if (loan.holds.length > 0) {
            loan.status = 'blocked';
        } else {
            loan.status = 'approved';
            loan.approvedAt = loan.approvedAt ?? nowIso(this.now);
        }
        this._describeLoanAvailability(loan);
    }

    _describeLoanAvailability(loan) {
        if (['delivered', 'partially-returned'].includes(loan.status)) {
            const outstanding = loan.outstanding;
            const parked = outstanding.filter(id => this._unitOfLabel(id)?.status !== 'confirmed');
            loan.availability = {
                kind: 'in-custody',
                total: outstanding.length,
                actionable: outstanding.filter(id => !parked.includes(id)),
                parked,
                returned: loan.scope.labels.filter(id => !outstanding.includes(id))
            };
            return;
        }
        if (loan.status === 'requested' || loan.status === 'approved' || loan.status === 'blocked') {
            const blockedUnits = new Map();
            for (const id of loan.scope.labels) {
                if (!this._isParkedLabel(id)) continue;
                const unit = this._unitOfLabel(id);
                const key = unit?.id ?? `unknown:${id}`;
                const entry = blockedUnits.get(key) ?? { unit: unit?.id ?? null, labels: [], alternatives: [] };
                entry.labels.push(id);
                entry.alternatives = unit?.provenance?.candidates ?? unit?.labels ?? [];
                if (unit?.status === 'disputed') {
                    entry.disputed = true;
                    entry.claims = this._openClaimsFor(unit.id);
                }
                blockedUnits.set(key, entry);
            }
            const blocked = [...blockedUnits.values()];
            const parkedLabels = unique(blocked.flatMap(entry => entry.labels));
            const actionable = loan.scope.labels.filter(id => !parkedLabels.includes(id));
            const remaining = unique(actionable.flatMap(id => this._clausesOf(id)));
            loan.availability = {
                kind: 'not-delivered',
                total: loan.scope.labels.length,
                actionable,
                parked: parkedLabels,
                units: blocked,
                purposeForActionable: remaining.length
                    ? this._purposeCheck(loan.purpose, remaining)
                    : { allowed: false, purpose: loan.purpose, allowedBy: [], blockers: [{ reason: 'no-actionable-scope' }] }
            };
            return;
        }
        loan.availability = { kind: 'closed', total: loan.scope.labels.length, actionable: [], parked: [] };
    }

    _isParkedLabel(labelId) {
        const unit = this._unitOfLabel(labelId);
        if (!unit || unit.status !== 'confirmed') return true;
        return [...this.proposals.values()].some(proposal =>
            proposal.status === 'pending'
            && proposal.kind === 'split'
            && proposal.unit === unit.id
            && proposal.unassigned.includes(labelId));
    }

    _unitOfLabel(labelId) {
        return this.units.get(this.membership.get(labelId)) ?? null;
    }

    _openClaimsFor(unitId) {
        return [...this.proposals.values()]
            .filter(proposal => proposal.status === 'pending' && (
                proposal.unit === unitId
                || proposal._internal?.leftUnit === unitId
                || proposal._internal?.rightUnit === unitId))
            .map(proposal => ({
                proposal: proposal.id,
                kind: proposal.kind,
                holder: proposal.holder,
                evidence: proposal.evidence
            }));
    }

    // ---------------------------------------------------------- proposals

    _nextProposalId() {
        this.proposalCounter += 1;
        return `prop-${String(this.proposalCounter).padStart(3, '0')}`;
    }

    _actor(actor) {
        if (!actor || typeof actor !== 'object') fail('forbidden', '需要工作人员身份', 403);
        if (!STAFF_ROLES.has(actor.role)) fail('forbidden', '需要工作人员身份', 403);
        return { id: actor.id ?? actor.role, role: actor.role };
    }

    _requireRole(actor, roles, action) {
        const who = this._actor(actor);
        if (!roles.has(who.role)) {
            fail('forbidden', `${who.role} 不能执行 ${action}`, 403, { allowed: [...roles] });
        }
        return who;
    }

    _resolveUnitRef(ref) {
        if (typeof ref === 'string' && this.units.has(ref)) return ref;
        const labelId = this._labelIdFromStore(ref);
        if (!labelId) fail('unknown-label', '编号在该颁发方与序列范围内不存在', 422, { unresolved: [ref] });
        const unitId = this.membership.get(labelId);
        if (!unitId || !this.units.has(unitId)) {
            fail('stale-unit', '该编号当前不属于任何有效保管单元', 409, { label: labelId });
        }
        return unitId;
    }

    _unitLabels(unitId) {
        return [...this.units.get(unitId).labels];
    }

    _relatedEvidence(leftLabels, rightLabels) {
        const left = new Set(leftLabels);
        const right = new Set(rightLabels);
        const related = [];
        const contrary = [];
        for (const row of this.evidence.values()) {
            const crosses = (left.has(row.left) && right.has(row.right))
                || (left.has(row.right) && right.has(row.left));
            if (crosses) {
                related.push(clone(row));
                if (row.kind === 'distinct-physical-item') contrary.push(clone(row));
            }
        }
        return { related, contrary };
    }

    _positiveBasis(leftLabels, rightLabels) {
        const { related } = this._relatedEvidence(leftLabels, rightLabels);
        const matching = related.filter(row => row.kind === 'matching-mark');
        const receipts = new Set();
        for (const labelId of [...leftLabels, ...rightLabels]) {
            for (const receipt of this._receiptsOf(labelId)) receipts.add(receipt.donation);
        }
        const sharedReceipt = [...this.receipts.values()].find(receipt =>
            receipt.labels.some(id => leftLabels.includes(id))
            && receipt.labels.some(id => rightLabels.includes(id)));
        return {
            evidence: matching.map(row => row.id),
            sharedReceipt: sharedReceipt ? sharedReceipt.id : null,
            sameDonation: receipts.size === 1,
            positive: matching.length > 0 || Boolean(sharedReceipt) || receipts.size === 1
        };
    }

    _proposalView(proposal) {
        const view = clone(proposal);
        delete view._internal;
        view.catalogVersion = this._currentVersion().version;
        return view;
    }

    proposeMerge({ left, right, basis = {}, note }, actor) {
        const who = this._requireRole(actor, PROPOSAL_ROLES, '提出并件');
        const leftUnit = this._resolveUnitRef(left);
        const rightUnit = this._resolveUnitRef(right);
        if (leftUnit === rightUnit) {
            fail('same-unit', '两侧已经属于同一保管单元', 409, { unit: leftUnit });
        }
        const leftLabels = this._unitLabels(leftUnit);
        const rightLabels = this._unitLabels(rightUnit);
        const { related, contrary } = this._relatedEvidence(leftLabels, rightLabels);
        if (contrary.length > 0) {
            fail('contradictory-evidence', '现有观察表明两侧是不同实物，不能并件', 422, {
                evidence: contrary.map(row => row.id)
            });
        }

        const explicit = listOf(basis.evidence, 'basis.evidence');
        const unknown = explicit.filter(id => !this.evidence.has(id));
        if (unknown.length > 0) {
            fail('unknown-evidence', '引用了不存在的观察记录', 422, { evidence: unknown });
        }
        for (const id of explicit) {
            const row = this.evidence.get(id);
            const crosses = (leftLabels.includes(row.left) && rightLabels.includes(row.right))
                || (leftLabels.includes(row.right) && rightLabels.includes(row.left));
            if (!crosses) {
                fail('unrelated-evidence', '观察记录没有连接并件的两侧', 422, { evidence: id });
            }
        }
        const explicitRows = explicit.map(id => this.evidence.get(id));
        const positive = this._positiveBasis(leftLabels, rightLabels);
        const donations = unique([
            ...leftLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.donation)),
            ...rightLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.donation))
        ]);
        const holders = unique([
            ...leftLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.holder)),
            ...rightLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.holder))
        ]);
        const clauseSets = [leftLabels, rightLabels].map(labels => unique(labels.flatMap(id => this._clausesOf(id))).sort().join('|'));
        const requiresDonationSignOff = donations.length > 1 || holders.length > 1
            || clauseSets[0] !== clauseSets[1] || !positive.positive;
        const labels = [...leftLabels, ...rightLabels].sort();
        const mergedUnit = this._composeUnit(labels, {
            status: 'confirmed',
            createdVersion: this._currentVersion().version + 1,
            provenance: { kind: 'merge', proposal: null, from: [leftUnit, rightUnit] }
        });

        const proposal = {
            id: this._nextProposalId(),
            kind: 'merge',
            status: 'pending',
            proposer: who,
            note: note ?? null,
            createdAt: nowIso(this.now),
            updatedAt: nowIso(this.now),
            basis: {
                evidence: unique([...explicit, ...related.map(row => row.id)]),
                receipts: unique([
                    ...leftLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.id)),
                    ...rightLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.id))
                ]),
                note: basis.note ?? null
            },
            positiveBasis: positive,
            from: [
                { unit: leftUnit, labels: [...leftLabels], holders: unique(leftLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.holder))) },
                { unit: rightUnit, labels: [...rightLabels], holders: unique(rightLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.holder))) }
            ],
            mergedUnit: mergedUnit.id,
            labels,
            donations,
            holders,
            receipts: mergedUnit.receipts,
            requiresDonationSignOff,
            requiresPreservationReview: true,
            review: null,
            signature: null,
            warnings: []
        };
        if (!positive.positive) proposal.warnings.push({ code: 'weak-basis', message: '没有标记或接收单支撑并件；启用前需要捐赠协议负责人的签认' });
        if (explicitRows.some(row => row.kind === 'matching-mark') === false && related.length === 0) {
            proposal.warnings.push({ code: 'no-matching-mark', message: '未见同一铭牌或刻印的观察' });
        }
        proposal.nextActions = this._mergeNextActions(proposal);
        proposal._internal = { leftUnit, rightUnit };
        this.proposals.set(proposal.id, proposal);
        this._bump();
        return this._proposalView(proposal);
    }

    proposeSplit({ unit, groups, basis = {}, note }, actor) {
        const who = this._requireRole(actor, PROPOSAL_ROLES, '提出拆件');
        const unitId = this._resolveUnitRef(unit);
        if (this.units.get(unitId).status !== 'confirmed') {
            fail('unit-not-confirmed', '该保管单元尚未核对清楚，不能作为拆件依据', 409, { unit: unitId });
        }
        const unitLabels = this._unitLabels(unitId);
        if (unitLabels.length < 2) {
            fail('nothing-to-split', '该保管单元只有一件实物，无法拆件', 409, { unit: unitId });
        }
        const requested = listOf(groups, 'groups');
        const plan = requested.length === 0
            ? unitLabels.map(label => ({ labels: [label] }))
            : requested;
        const seen = new Set();
        const normalized = plan.map((group, index) => {
            const labels = this._resolveLabelRefs(listOf(group?.labels, `groups[${index}].labels`));
            for (const label of labels) {
                if (!unitLabels.includes(label)) {
                    fail('label-not-in-unit', '分组里的编号不属于要拆的保管单元', 422, { label, unit: unitId });
                }
                if (seen.has(label)) {
                    fail('duplicate-grouping', '同一编号被分到多个拆出项', 422, { label });
                }
                seen.add(label);
            }
            return {
                key: typeof group?.key === 'string' ? group.key : `piece-${index + 1}`,
                labels,
                verified: group?.verified === true,
                holder: typeof group?.holder === 'string' ? group.holder : null,
                part: typeof group?.part === 'string' ? group.part : null
            };
        });
        const unassigned = unitLabels.filter(label => !seen.has(label));

        const proposal = {
            id: this._nextProposalId(),
            kind: 'split',
            status: 'pending',
            proposer: who,
            note: note ?? null,
            createdAt: nowIso(this.now),
            updatedAt: nowIso(this.now),
            basis: {
                evidence: unique([
                    ...listOf(basis.evidence, 'basis.evidence'),
                    ...[...this.evidence.values()]
                        .filter(row => unitLabels.includes(row.left) || unitLabels.includes(row.right))
                        .map(row => row.id)
                ]),
                receipts: unique(unitLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.id))),
                note: basis.note ?? null
            },
            unit: unitId,
            originalLabels: [...unitLabels],
            groups: normalized,
            unassigned,
            donations: unique(unitLabels.flatMap(id => this._receiptsOf(id).map(receipt => receipt.donation))),
            requiresDonationSignOff: false,
            requiresPreservationReview: true,
            review: null,
            signature: null,
            warnings: []
        };
        for (const id of proposal.basis.evidence) {
            if (!this.evidence.has(id)) fail('unknown-evidence', '引用了不存在的观察记录', 422, { evidence: id });
        }
        if (unassigned.length > 0) {
            proposal.warnings.push({
                code: 'unassigned-labels',
                message: '有编号未落到任何拆出项，启用后这些实物会进入待核',
                labels: unassigned
            });
        }
        proposal.nextActions = this._splitNextActions(proposal);
        proposal._internal = { unitId };
        this.proposals.set(proposal.id, proposal);
        this._bump();
        return this._proposalView(proposal);
    }

    _mergeNextActions(proposal) {
        const actions = [];
        if (!proposal.review) actions.push({ action: 'preservation-review', required: true });
        if (proposal.requiresDonationSignOff && !proposal.signature) {
            actions.push({ action: 'donation-sign-off', required: true, reason: 'donations-differ' });
        }
        if (proposal.review && (!proposal.requiresDonationSignOff || proposal.signature)) {
            actions.push({ action: 'activate', required: true });
        }
        return actions;
    }

    _splitNextActions(proposal) {
        const actions = [];
        if (!proposal.review) actions.push({ action: 'preservation-review', required: true });
        if (proposal.review) actions.push({ action: 'activate', required: true });
        return actions;
    }

    _refreshProposalActions(proposal) {
        proposal.nextActions = proposal.kind === 'merge'
            ? this._mergeNextActions(proposal)
            : this._splitNextActions(proposal);
    }

    getProposal(id) {
        const proposal = this.proposals.get(id);
        if (!proposal) fail('not-found', '没有这条审批记录', 404);
        return this._proposalView(proposal);
    }

    listProposals({ status, unit, kind } = {}) {
        return [...this.proposals.values()]
            .filter(proposal => !status || proposal.status === status)
            .filter(proposal => !kind || proposal.kind === kind)
            .filter(proposal => !unit || proposal.unit === unit || proposal._internal?.leftUnit === unit || proposal._internal?.rightUnit === unit)
            .map(proposal => this._proposalView(proposal));
    }

    reviewProposal(id, { decision, note, checked = [], holder, at }, actor) {
        const who = this._requireRole(actor, new Set([ROLE.PRESERVATION, ROLE.ADMIN]), '保存核对');
        const proposal = this.proposals.get(id);
        if (!proposal) fail('not-found', '没有这条审批记录', 404);
        if (proposal.status !== 'pending') {
            fail('proposal-closed', '该审批已经有结论，不能重复核对', 409, { status: proposal.status });
        }
        if (decision !== 'approve' && decision !== 'reject') {
            fail('invalid-input', 'decision 必须是 approve 或 reject', 400);
        }
        const inspected = listOf(checked, 'checked').flatMap(ref => {
            const labelId = this._labelIdFromStore(ref);
            return labelId ? [labelId] : [];
        });
        const checkedLabels = unique([...inspected, ...listOf(checked, 'checked').filter(ref => this.labels.has(ref))]);
        if (decision === 'approve') {
            const needed = proposal.kind === 'merge'
                ? proposal.labels
                : unique(proposal.groups.filter(group => group.verified === true).flatMap(group => group.labels));
            const missing = needed.filter(label => !checkedLabels.includes(label));
            if (missing.length > 0) {
                fail('review-incomplete', '保存核对没有覆盖要确认的实物', 422, { missing, checked: checkedLabels });
            }
        }
        proposal.review = {
            decision,
            by: who,
            at: at ?? nowIso(this.now),
            note: note ?? null,
            checked: checkedLabels,
            holder: holder ?? null,
            checkedAt: nowIso(this.now)
        };
        proposal.updatedAt = nowIso(this.now);
        if (decision === 'reject') {
            proposal.status = 'rejected';
            proposal.nextActions = [];
            proposal.resolvedAt = nowIso(this.now);
            this._bump();
            return this._proposalView(proposal);
        }

        proposal.status = 'reviewed';
        const missing = proposal.kind === 'merge'
            ? (proposal.requiresDonationSignOff ? 'donation-sign-off' : 'activate')
            : 'activate';
        if (proposal.kind === 'split' && proposal.unassigned.length > 0) {
            proposal.warnings = proposal.warnings.map(warning => warning.code === 'unassigned-labels'
                ? { ...warning, willPark: true, message: '启用后这些编号会进入待核，相关借调也会挂起' }
                : warning);
        }
        proposal.nextActions = [{ action: missing, required: true }];
        this._bump();
        return this._proposalView(proposal);
    }

    signProposal(id, { decision, note, at }, actor) {
        const who = this._requireRole(actor, new Set([ROLE.DONATION, ROLE.ADMIN]), '捐赠协议签认');
        const proposal = this.proposals.get(id);
        if (!proposal) fail('not-found', '没有这条审批记录', 404);
        if (proposal.kind !== 'merge') {
            fail('invalid-signature', '拆件不需要捐赠协议签认', 409, { kind: proposal.kind });
        }
        if (proposal.status !== 'reviewed' && proposal.status !== 'pending') {
            fail('proposal-closed', '该审批已经有结论，不能签认', 409, { status: proposal.status });
        }
        if (decision !== 'sign' && decision !== 'decline') {
            fail('invalid-input', 'decision 必须是 sign 或 decline', 400);
        }
        proposal.signature = {
            decision,
            by: who,
            at: at ?? nowIso(this.now),
            note: note ?? null,
            signedAt: nowIso(this.now)
        };
        proposal.updatedAt = nowIso(this.now);
        if (decision === 'decline') {
            proposal.status = 'rejected';
            proposal.nextActions = [];
            proposal.resolvedAt = nowIso(this.now);
            this._bump();
            return this._proposalView(proposal);
        }
        proposal.status = proposal.review ? 'reviewed' : 'pending';
        this._refreshProposalActions(proposal);
        this._bump();
        return this._proposalView(proposal);
    }

    activateProposal(id, { at, actor: _ignored } = {}, actor) {
        const who = this._requireRole(actor, new Set([ROLE.CATALOGER, ROLE.STAFF, ROLE.ADMIN]), '启用审批结论');
        const proposal = this.proposals.get(id);
        if (!proposal) fail('not-found', '没有这条审批记录', 404);
        if (proposal.status === 'activated') {
            return { proposal: this._proposalView(proposal), version: this.versionAt(proposal.activatedAt) };
        }
        if (proposal.status === 'rejected') fail('proposal-closed', '该审批已被否决', 409);
        if (!proposal.review || proposal.review.decision !== 'approve') {
            fail('review-required', '保存部门尚未核对实际保管单元', 409, {
                nextActions: proposal.nextActions
            });
        }
        if (proposal.kind === 'merge' && proposal.requiresDonationSignOff && proposal.signature?.decision !== 'sign') {
            fail('sign-off-required', '捐赠协议负责人尚未签认物权范围', 409, {
                nextActions: proposal.nextActions,
                holders: proposal.holders,
                donations: proposal.donations
            });
        }

        const applied = proposal.kind === 'merge'
            ? this._applyMerge(proposal)
            : this._applySplit(proposal);
        proposal.status = 'activated';
        proposal.activatedAt = at ?? nowIso(this.now);
        proposal.updatedAt = proposal.activatedAt;
        proposal.nextActions = [];
        proposal.result = applied.result;
        this._bump();
        return { proposal: this._proposalView(proposal), version: applied.version };
    }

    _retireUnit(unitId, reason, proposalId) {
        const unit = this.units.get(unitId);
        if (!unit) return;
        unit.status = 'superseded';
        unit.retiredVersion = this._currentVersion().version + 1;
        unit.supersededBy = reason;
        unit.supersededByProposal = proposalId;
        this.unitArchive.set(unitId, clone(unit));
        this.units.delete(unitId);
    }

    _installUnit(unit) {
        unit.createdVersion = this._currentVersion().version + 1;
        this.units.set(unit.id, unit);
        this.unitArchive.set(unit.id, clone(unit));
        for (const label of unit.labels) this.membership.set(label, unit.id);
        return unit;
    }

    _applyMerge(proposal) {
        const versionBefore = this._currentVersion().version;
        for (const item of proposal.from) {
            const live = this.units.get(item.unit);
            if (!live) fail('stale-unit', '并件的来源单元已经不在当前目录', 409, { unit: item.unit });
            const same = [...live.labels].sort().join('|') === [...item.labels].sort().join('|');
            if (!same) fail('stale-unit', '来源单元在审批期间变化，请重新提出并件', 409, { unit: item.unit });
        }
        const merged = this._composeUnit(proposal.labels, {
            status: 'confirmed',
            createdVersion: versionBefore + 1,
            provenance: { kind: 'merge', proposal: proposal.id, from: proposal.from.map(item => item.unit) }
        });
        merged.marks = unique(proposal.labels.flatMap(id => this.labels.get(id).marks ?? []));
        if (this.units.has(merged.id)) {
            fail('unit-exists', '已经存在包含这些实物的保管单元', 409, { unit: merged.id });
        }
        for (const item of proposal.from) this._retireUnit(item.unit, proposal.id, proposal.id);
        this._installUnit(merged);
        const version = this._commitVersion({
            reason: `合并 ${proposal.from.map(item => item.unit).join(' + ')}`,
            kind: 'merge',
            actor: proposal.review.by,
            proposalId: proposal.id,
            details: { mergedUnit: merged.id, from: proposal.from.map(item => ({ unit: item.unit, labels: item.labels })), labels: merged.labels }
        });
        this._addEvent({
            at: version.at,
            action: 'catalog-merged',
            labels: merged.labels,
            proposal: proposal.id,
            by: proposal.review.by
        });
        const followUp = this._afterActivation();
        return {
            version,
            result: {
                mergedUnit: merged.id,
                labels: merged.labels,
                retiredUnits: proposal.from.map(item => item.unit),
                followUp
            }
        };
    }

    _applySplit(proposal) {
        const versionBefore = this._currentVersion().version;
        const original = this.units.get(proposal.unit);
        if (!original) fail('stale-unit', '原保管单元已经不在当前目录', 409);
        if (original.labels.slice().sort().join('|') !== proposal.originalLabels.slice().sort().join('|')) {
            fail('stale-unit', '原保管单元在审批期间变化，请重新提出拆件', 409, {
                unit: proposal.unit,
                expected: proposal.originalLabels,
                actual: original.labels
            });
        }

        const createdUnits = [];
        const parkedUnits = [];
        const assignments = new Map();

        for (const group of proposal.groups) {
            const conflicting = group.labels.filter(label => assignments.has(label));
            if (conflicting.length > 0) fail('stale-proposal', '拆件分组重复', 409, { labels: conflicting });
            const inheritsFrom = original.status === 'confirmed' && group.verified === true;
            const unit = inheritsFrom
                ? this._composeUnit(group.labels, {
                    status: 'confirmed',
                    createdVersion: versionBefore + 1,
                    provenance: {
                        kind: 'split',
                        proposal: proposal.id,
                        from: proposal.unit,
                        inherits: true,
                        verifiedBy: proposal.review.checked,
                        holder: group.holder ?? proposal.review.holder ?? null
                    }
                })
                : this._composeUnit(group.labels, {
                    status: 'unverified',
                    createdVersion: versionBefore + 1,
                    provenance: {
                        kind: 'split',
                        proposal: proposal.id,
                        from: proposal.unit,
                        inherits: false,
                        reason: 'piece-not-identified',
                        candidates: [...original.labels],
                        holder: group.holder ?? null,
                        part: group.part ?? null
                    }
                });
            if (group.holder) {
                unit.holders = unique([...unit.holders, group.holder]);
            }
            if (inheritsFrom) {
                unit.marks = unique(group.labels.flatMap(label => this.labels.get(label).marks ?? []));
            }
            createdUnits.push(unit);
        }

        if (proposal.unassigned.length > 0) {
            const parked = this._composeUnit(proposal.unassigned, {
                status: 'unverified',
                createdVersion: versionBefore + 1,
                provenance: {
                    kind: 'split',
                    proposal: proposal.id,
                    from: proposal.unit,
                    inherits: false,
                    reason: 'not-assigned-to-piece',
                    candidates: [...original.labels]
                }
            });
            parkedUnits.push(parked);
        }

        this._retireUnit(proposal.unit, proposal.id, proposal.id);
        for (const unit of [...createdUnits, ...parkedUnits]) this._installUnit(unit);

        const version = this._commitVersion({
            reason: `拆分 ${proposal.unit}`,
            kind: 'split',
            actor: proposal.review.by,
            proposalId: proposal.id,
            details: {
                from: proposal.unit,
                pieces: createdUnits.map(unit => ({
                    unit: unit.id,
                    labels: unit.labels,
                    confirmed: unit.status === 'confirmed',
                    holder: unit.provenance.holder
                })),
                parked: parkedUnits.map(unit => ({ unit: unit.id, labels: unit.labels }))
            }
        });
        this._addEvent({
            at: version.at,
            action: 'catalog-split',
            labels: [...createdUnits, ...parkedUnits].flatMap(unit => unit.labels),
            proposal: proposal.id,
            by: proposal.review.by
        });
        const followUp = this._afterActivation();
        return {
            version,
            result: {
                from: proposal.unit,
                pieces: createdUnits.map(unit => ({
                    unit: unit.id,
                    labels: unit.labels,
                    status: unit.status,
                    holder: unit.provenance.holder
                })),
                parked: parkedUnits.map(unit => ({ unit: unit.id, labels: unit.labels })),
                followUp
            }
        };
    }

    _afterActivation() {
        const log = { loans: [] };
        for (const loan of this.loans.values()) {
            /* 未交付：整单按新事实重新核准。已交付：范围与回库事实不动，只重新描述。 */
            if (['requested', 'approved', 'blocked'].includes(loan.status) && !loan.deliveredAt) {
                const before = loan.status;
                this._refreshRequest(loan);
                log.loans.push({
                    reference: loan.reference,
                    action: before === loan.status ? 'unchanged' : 'reevaluated',
                    status: loan.status,
                    availability: loan.availability,
                    conflicts: this._conflictsFor(loan).conflicts
                });
            } else if (loan.deliveredAt) {
                this._describeLoanAvailability(loan);
                log.loans.push({ reference: loan.reference, action: 'delivery-unchanged', status: loan.status });
            }
        }
        const overlaps = this._deliveryOverlaps();
        for (const overlap of overlaps) {
            for (const reference of overlap.references) {
                const entry = log.loans.find(item => item.reference === reference);
                if (entry) entry.overlap = overlap;
                else log.loans.push({ reference, action: 'delivery-overlap', status: this.loans.get(reference)?.status, overlap });
            }
        }
        if (overlaps.length > 0) log.overlaps = overlaps;
        return log;
    }

    _deliveryOverlaps() {
        const holders = new Map();
        for (const loan of this.loans.values()) {
            if (!loan.deliveredAt) continue;
            for (const label of loan.outstanding) {
                const unit = this.membership.get(label);
                if (!unit) continue;
                const list = holders.get(unit) ?? [];
                if (!list.includes(loan.reference)) list.push(loan.reference);
                holders.set(unit, list);
            }
        }
        return [...holders.entries()]
            .filter(([, references]) => references.length > 1)
            .map(([unit, references]) => ({
                unit,
                references: [...references].sort(),
                labels: this.units.get(unit)?.labels ?? [],
                message: '同一实物出现在多张交付单的未回库范围内，需要按实际归还核对'
            }));
    }

    // --------------------------------------------------------------- loans

    _newReference() {
        const used = [...this.loans.keys()]
            .map(reference => /^L-(\d+)$/.exec(reference)?.[1])
            .filter(Boolean)
            .map(Number);
        return `L-${Math.max(126, ...used) + 1}`;
    }

    _receiptsFor({ receipt, donor, labels }) {
        const receiptId = text(receipt, 'receipt', { required: false });
        if (receiptId) {
            const found = this.receipts.get(receiptId);
            if (!found) fail('unknown-receipt', '接收单不存在', 422, { receipt: receiptId });
            return [found];
        }
        const donation = text(donor, 'donor');
        if (!donation) fail('invalid-input', '需要 receipt 或 donor 与 labels', 400);
        const refs = listOf(labels, 'labels', { required: true });
        const resolved = this._resolveLabelRefs(refs);
        const found = resolved.map(labelId => {
            const candidate = this.receiptsByIdentity.get(`${donation}\u0000${labelId}`);
            if (!candidate) {
                fail('label-outside-receipt', '该编号不在这位捐赠方的接收记录里', 422, {
                    donor: donation,
                    label: labelId
                });
            }
            return candidate;
        });
        return unique(found);
    }

    _canonicalLoan(receiptId, purpose, who) {
        const candidates = [...this.loans.values()]
            .filter(loan => loan.receipt === receiptId && loan.purpose === purpose)
            .filter(loan => sameActor(loan.requestedBy, who))
;
        if (candidates.length === 0) return null;
        return candidates.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)))[0];
    }

    requestLoan({ reference, receipt, donor, labels, purpose, at }, actor) {
        const who = this._requireRole(actor, LOAN_ROLES, '登记借调');
        const ticket = typeof reference === 'string' && reference ? reference : this._newReference();
        if (this.loans.has(ticket)) {
            fail('duplicate-reference', '该借调单号已经存在', 409, { reference: ticket });
        }
        const receiptHint = text(receipt, 'receipt', { required: false });
        const receipts = this._receiptsFor({ receipt, donor, labels });
        const clauseIds = unique(receipts.map(candidate => candidate.clause));
        for (const clauseId of clauseIds) {
            if (!clauseUsable(this.clauses.get(clauseId))) {
                fail('clause-unusable', '接收单的捐赠条款不完整', 422, { clause: clauseId });
            }
        }
        const requested = this._resolveLabelRefs(listOf(labels, 'labels', { required: true }));
        for (const label of requested) {
            if (!receipts.some(candidate => candidate.labels.includes(label))) {
                fail('label-outside-receipt', '编号不在该接收单的登记范围内', 422, {
                    label,
                    receipts: receipts.map(candidate => candidate.id),
                    receiptLabels: unique(receipts.flatMap(candidate => candidate.labels))
                });
            }
        }
        /* 同一捐赠方名下的接收单视为同一条借出依据。 */
        const scopeReceipt = this.receiptsByIdentity.get(`${receipts[0].donation}\u0000${requested[0]}`) ?? receipts[0];
        const loanReceipts = receipts.filter(candidate => requested.some(label => candidate.labels.includes(label)));
        const expanded = this._expandLabelsToUnits(requested);
        const purposeInput = text(purpose, 'purpose');
        const loan = this._blankLoan({
            reference: ticket,
            receipt: receipts.some(candidate => candidate.id === receiptHint) ? receiptHint : receipts[0].id,
            purpose: purposeInput,
            requestedAt: at ?? nowIso(this.now),
            requestedBy: who,
            labels: expanded.labels
        });
        loan.scope.units = expanded.units;
        loan.originalRequested = [...requested];
        loan.donor = scopeReceipt.donation;
        loan.receipts = loanReceipts.map(candidate => candidate.id);
        const canonical = reference ? null : this._canonicalLoan(loan.receipt, loan.purpose, who);
        if (canonical && canonical.scope.labels.some(label => loan.scope.labels.includes(label))) {
            this._describeLoanAvailability(canonical);
            const view = this._loanView(canonical);
            view.reused = true;
            view.requested = false;
            view.requestedLabels = requested;
            return view;
        }
        const competitors = this._competingRequests(loan);
        const duplicate = competitors.find(other => other.duplicateRequest);
        if (duplicate) {
            fail('duplicate-request', '同一实物已经有相同的借出申请，请沿用原单号', 409, {
                reference: duplicate.reference,
                status: duplicate.status
            });
        }
        this.loans.set(ticket, loan);
        this._addEvent({
            at: loan.requestedAt,
            action: 'loan-requested',
            reference: ticket,
            labels: expanded.labels,
            purpose: loan.purpose,
            by: who
        });
        this._refreshRequest(loan);
        loan.competingRequests = this._competingRequests(loan);
        this._bump();
        return this._loanView(loan);
    }

    /* 同一实物（按当前保管单元）只允许一张交付单未回库。 */
    _conflictsFor(loan, labels = loan.scope.labels) {
        const mine = new Set(labels);
        const units = new Set(labels.map(label => this.membership.get(label)).filter(Boolean));
        const conflicts = [];
        for (const other of this.loans.values()) {
            if (other.reference === loan.reference) continue;
            if (!['delivered', 'partially-returned'].includes(other.status)) continue;
            for (const label of other.outstanding) {
                const unit = this.membership.get(label);
                if (!mine.has(label) && !(unit && units.has(unit))) continue;
                conflicts.push({
                    reference: other.reference,
                    label,
                    unit: unit ?? null,
                    holder: this.receipts.get(other.receipt)?.holder ?? null,
                    deliveredAt: other.deliveredAt,
                    status: 'already-out'
                });
            }
        }
        return { conflicts };
    }

    _competingRequests(loan, labels = loan.scope.labels) {
        const units = new Set(labels.map(label => this.membership.get(label)).filter(Boolean));
        return [...this.loans.values()]
            .filter(other => other.reference !== loan.reference)
            .filter(other => !other.deliveredAt)
            .filter(other => ['requested', 'approved', 'blocked'].includes(other.status))
            .filter(other => other.scope.labels.some(label => units.has(this.membership.get(label))))
            .map(other => ({
                reference: other.reference,
                status: other.status,
                requestedAt: other.requestedAt,
                purpose: other.purpose,
                labels: other.scope.labels.filter(label => units.has(this.membership.get(label))),
                duplicateRequest: sameActor(other.requestedBy, loan.requestedBy)
                    && other.purpose === loan.purpose
                    && other.receipt === loan.receipt
            }));
    }

    _loanView(loan) {
        const view = clone(loan);
        view.conflicts = clone(this._conflictsFor(loan).conflicts);
        view.overlap = this._deliveryOverlaps().find(item => item.references.includes(loan.reference)) ?? null;
        view.reference = loan.reference;

        if (view.conflicts.length > 0) view.bookable = false;
        return view;
    }

    getLoan(reference) {
        const loan = this.loans.get(reference);
        if (!loan) fail('not-found', '没有这张借调单', 404);
        this._describeLoanAvailability(loan);
        return this._loanView(loan);
    }

    listLoans({ status, receipt, reference, label, purpose } = {}) {
        return [...this.loans.values()]
            .filter(loan => !status || loan.status === status)
            .filter(loan => !receipt || loan.receipt === receipt)
            .filter(loan => !purpose || loan.purpose === purpose)
            .filter(loan => !reference || loan.reference === reference)
            .filter(loan => !label || loan.scope.labels.includes(label))
            .map(loan => {
                this._describeLoanAvailability(loan);
                return this._loanView(loan);
            });
    }

    deliverLoan(reference, { at, labels } = {}, actor) {
        const who = this._requireRole(actor, LOAN_ROLES, '确认交付');
        const loan = this.loans.get(reference);
        if (!loan) fail('not-found', '没有这张借调单', 404);
        if (['delivered', 'partially-returned', 'returned'].includes(loan.status)) {
            return this._loanView(loan);
        }
        const receipt = this.receipts.get(loan.receipt);
        const requested = labels ? this._resolveLabelRefs(listOf(labels, 'labels')) : loan.scope.labels;
        /* 已交付的部分不再重复核对；其余一律要走当前保管单元的核对结果。 */
        const inherited = loan.outstanding.filter(label => !requested.includes(label));
        this._promotedScope(requested, inherited);
        /* 交付时按“当前保管单元”锁定范围：并件后同一实物不能被另一张单再借一次。 */
        const expanded = this._expandLabelsToUnits(requested);
        const scope = this._promotedScope(expanded.labels, inherited);
        const conflicts = this._conflictsFor(loan, scope);
        if (conflicts.conflicts.length > 0) {
            fail('label-already-out', '同一实物已经在另一张交付单上未回库', 409, {
                conflicts: conflicts.conflicts,
                previousReference: conflicts.conflicts[0].reference
            });
        }
        const competitors = this._competingRequests(loan, scope);
        const duplicate = competitors.find(other => other.duplicateRequest);
        if (duplicate) {
            fail('duplicate-request', '同一实物已经有相同的借出申请，请沿用原单号', 409, {
                reference: duplicate.reference,
                status: duplicate.status,
                competing: competitors
            });
        }
        const check = this._purposeCheck(loan.purpose, unique(scope.flatMap(id => this._clausesOf(id))));
        if (!check.allowed) {
            fail('purpose-not-permitted', '该用途不在对应的捐赠条款范围内', 403, { check });
        }
        const stillParked = loan.scope.labels.filter(label => !scope.includes(label) && this._isParkedLabel(label));
        loan.status = 'delivered';
        loan.deliveredAt = at ?? nowIso(this.now);
        loan.deliveredBy = who;
        loan.scope.labels = unique([...loan.scope.labels, ...scope]);
        loan.scope.units = this._scopeUnits(loan.scope.labels);
        loan.outstanding = unique([...loan.outstanding, ...scope]);
        loan.clauseSnapshot = this._clauseSnapshotFor(loan.scope.labels);
        loan.purposeAllowed = check;
        loan.purposeVerifiedAt = loan.deliveredAt;
        loan.holds = stillParked.length > 0
            ? [{ kind: 'unverified-piece', message: '其余实物尚未核对到保管单元，未纳入本次交付', labels: stillParked }]
            : [];
        if (receipt) loan.donorConfirmed = true;
        this._addEvent({
            at: loan.deliveredAt,
            action: 'loan-delivered',
            reference: loan.reference,
            labels: scope,
            purpose: loan.purpose,
            by: who
        });
        this._describeLoanAvailability(loan);
        this._bump();
        return this._loanView(loan);
    }

    returnLoan(reference, { at, labels } = {}, actor) {
        const who = this._requireRole(actor, LOAN_ROLES, '登记归还');
        const requested = this._resolveLabelRefs(listOf(labels, 'labels', { required: true }));
        const loan = this._findDeliveryFor(reference);
        if (!loan) fail('not-found', '没有可对照的原交付单', 404, { reference });
        if (!loan.deliveredAt) fail('not-delivered', '这张单还没有交付记录', 409, { reference: loan.reference });

        const notOutstanding = requested.filter(label => !loan.outstanding.includes(label));
        if (notOutstanding.length > 0) {
            /* 整单拒绝，避免把不在交付范围内的实物记成已回库。 */
            fail('label-not-outstanding', '这些编号不在该交付单的未回库范围内', 409, {
                reference: loan.reference,
                labels: notOutstanding,
                outstanding: [...loan.outstanding]
            });
        }
        const returned = [];
        for (const label of requested) {
            const index = loan.outstanding.indexOf(label);
            if (index === -1) continue;
            loan.outstanding.splice(index, 1);
            returned.push(label);
        }
        /* 归还即使没有匹配到实物也不额外推进版本；有实际变化时由事件推进。 */
        if (returned.length > 0) {
            loan.returns.push({
                at: at ?? nowIso(this.now),
                by: who,
                labels: returned,
                againstReference: loan.reference
            });
            this._addEvent({
                at: at ?? nowIso(this.now),
                action: 'loan-returned',
                reference: loan.reference,
                labels: returned,
                by: who
            });
        }
        loan.status = loan.outstanding.length === 0 ? 'returned' : 'partially-returned';
        this._describeLoanAvailability(loan);
        const view = this._loanView(loan);
        view.accepted = returned;
        this._bump();
        return view;
    }

    _findDeliveryFor(reference) {
        const direct = this.loans.get(reference);
        return direct ?? null;
    }

    outstandingOf(reference) {
        const loan = this.loans.get(reference);
        if (!loan) fail('not-found', '没有这张借调单', 404);
        this._describeLoanAvailability(loan);
        return {
            reference: loan.reference,
            status: loan.status,
            deliveredAt: loan.deliveredAt,
            purpose: loan.purpose,
            clause: this.receipts.get(loan.receipt)?.clause ?? null,
            outstanding: loan.outstanding.map(id => ({
                label: this._describeLabel(id),
                unit: this.membership.get(id) ?? null,
                custody: this._unitOfLabel(id)?.status === 'confirmed' ? 'confirmed' : 'unverified',
                responsibility: this._responsibilityFor(loan, id)
            })),
            returns: clone(loan.returns),
            returnedBy: loan.returns.map(entry => entry.labels)
        };
    }

    _responsibilityFor(loan, labelId) {
        const unit = this._unitOfLabel(labelId);
        const receipt = this.receipts.get(loan.receipt);
        return {
            clause: receipt?.clause ?? null,
            holder: receipt?.holder ?? null,
            donor: receipt?.donation ?? null,
            unit: unit?.id ?? null,
            public: unit?.public ?? false,
            loanReference: loan.reference
        };
    }

    // ------------------------------------------------------------ citation

    citationView(id, { viewpoint = 'reader' } = {}) {
        const citation = this.citations.get(id);
        if (!citation) fail('not-found', '没有这条旧引文', 404);
        const audience = ['staff', 'cataloger', 'preservation'].includes(viewpoint) ? 'staff' : 'reader';
        const staff = audience === 'staff';
        const version = this.versionAt(citation.issued);

        const issuedUnits = unique(citation.labels
            .map(label => version.units.find(unit => unit.labels.includes(label))?.id))
            .filter(Boolean)
            .map(unitId => version.units.find(unit => unit.id === unitId));
        const publishedLabels = unique(issuedUnits
            .filter(unit => unit.status === 'confirmed' && unit.public)
            .flatMap(unit => unit.labels))
            .filter(label => citation.labels.includes(label));
        const hiddenLabels = citation.labels.filter(label => !publishedLabels.includes(label));

        /* 引文当时已公开的范围：只描述当时公开的编号，不透露其余物件。 */
        const historicalScope = publishedLabels.map(label => {
            const unit = issuedUnits.find(candidate => candidate.labels.includes(label));
            return staff
                ? { label, unit: unit.id, ...this._describeLabel(label, { staff: true }) }
                : this._describeLabel(label);
        });

        const currentOf = label => this._unitOfLabel(label);
        const accessible = publishedLabels.filter(label => {
            const unit = currentOf(label);
            return unit && unit.status === 'confirmed' && unit.public && this._isLabelPublic(label);
        });
        const unresolved = publishedLabels.filter(label => !accessible.includes(label));

        const entryGroups = new Map();
        for (const label of accessible) {
            const unit = currentOf(label);
            const group = entryGroups.get(unit.id) ?? { unitId: unit.id, catalogId: this._catalogId(unit.id), labels: [] };
            group.labels.push(label);
            entryGroups.set(unit.id, group);
        }

        const entryPoints = [...entryGroups.values()].map(group => (staff
            ? {
                unit: group.unitId,
                catalogId: group.catalogId,
                labels: group.labels.map(label => this._describeLabel(label, { staff: true })),
                source: 'current'
            }
            : {
                catalogId: group.catalogId,
                labels: group.labels.map(label => this._describeLabel(label))
            }));

        let status;
        if (publishedLabels.length === 0) {
            status = 'no-public-portion';
        } else if (accessible.length === citation.labels.filter(label => this._isLabelPublic(label)).length
            && unresolved.length === 0) {
            status = 'locatable';
        } else if (accessible.length > 0) {
            status = 'partially-locatable';
        } else {
            status = 'contact-library';
        }

        const view = {
            citation: citation.id,
            issued: citation.issued,
            publicTitle: citation.publicTitle,
            status,
            historical: {
                version: version.version,
                at: version.at,
                scope: historicalScope,
                units: issuedUnits
                    .map(unit => (staff
                        ? { unit: unit.id, labels: [...unit.labels], public: unit.public, status: unit.status }
                        : { labels: unit.labels.filter(label => this._isLabelPublicAt(version, label)) }))
                    .filter(unit => staff || unit.labels.length > 0)
            },
            entryPoints,
            notice: null
        };

        if (status === 'partially-locatable') {
            view.notice = 'partial-scope';
            view.publishedScope = historicalScope;
        } else if (status === 'contact-library') {
            view.notice = 'contact-library';
            view.publishedScope = historicalScope;
        } else if (status === 'no-public-portion') {
            view.notice = 'no-public-portion';
        }
        if (staff) {
            view.staff = {
                unitIds: issuedUnits.map(unit => unit.id),
                hiddenLabels,
                missingLabels: unresolved,
                archived: issuedUnits
                    .filter(unit => !this.units.has(unit.id))
                    .map(unit => ({ unit: unit.id, labels: [...unit.labels], supersededByProposal: unit.supersededByProposal ?? null }))
            };
        }
        return view;
    }

    _isLabelPublicAt(version, labelId) {
        const unit = version.units.find(candidate => candidate.labels.includes(labelId));
        if (!unit) return false;
        return unit.public === true && this._isLabelPublic(labelId);
    }

    // ------------------------------------------------------------- lookups

    resolveLabel({ issuer, series, tag } = {}) {
        const key = normalizeIssuerSeries(issuer, series, tag);
        if (!key) fail('invalid-input', '需要 issuer、series、tag', 400);
        const label = this.labelsByNumber.get(key);
        if (!label) fail('unknown-label', '编号在该颁发方与序列范围内不存在', 422, { issuer, series, tag });
        const unit = this._unitOfLabel(label.id);
        return {
            label: clone(label),
            labelId: label.id,
            unit: unit ? { id: unit.id, status: unit.status, labels: unit.labels, holder: this._receiptsOf(label.id)[0]?.holder ?? null } : null,
            holders: this.receiptsByLabel.get(label.id)?.map(receipt => receipt.holder) ?? []
        };
    }

    unitView(unitId) {
        const unit = this.units.get(unitId) ?? this.unitArchive.get(unitId);
        if (!unit) fail('not-found', '没有这个保管单元', 404);
        const live = this.units.get(unitId) !== undefined;
        return {
            unit: unit.id,
            status: unit.status,
            public: unit.public,
            labels: unit.labels.map(id => this._describeLabel(id, { staff: true })),
            holders: unit.holders,
            receipts: unit.receipts,
            clauses: unit.clauses.map(id => clone(this.clauses.get(id))),
            createdVersion: unit.createdVersion,
            provenance: unit.provenance,
            live,
            successor: live ? null : unit.supersededByProposal ?? null
        };
    }

    listUnits({ status, label, public: wantPublic } = {}) {
        return [...this.units.values()]
            .filter(unit => !status || unit.status === status)
            .filter(unit => wantPublic == null || unit.public === Boolean(wantPublic))
            .filter(unit => !label || unit.labels.includes(label))
            .map(unit => clone(unit))
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    discrepancyReport() {
        const unverified = [...this.units.values()].filter(unit => unit.status !== 'confirmed');
        const pending = [...this.proposals.values()].filter(proposal => proposal.status === 'pending');
        const awaiting = [...this.loans.values()].filter(loan => !loan.deliveredAt);
        return {
            anomalies: clone(this.anomalies),
            unverifiedUnits: unverified.map(unit => ({ unit: unit.id, labels: unit.labels, provenance: unit.provenance })),
            pendingProposals: pending.map(proposal => ({ id: proposal.id, kind: proposal.kind, labels: proposal.labels ?? proposal.originalLabels })),
            awaitingLoanRequests: awaiting.map(loan => ({
                reference: loan.reference,
                status: loan.status,
                availability: loan.availability
            })),
            history: clone(this.events)
        };
    }

    catalogSnapshot({ publicOnly = false } = {}) {
        const version = this._currentVersion();
        return {
            version: version.version,
            at: version.at,
            units: version.units
                .filter(unit => !publicOnly || (unit.status === 'confirmed' && unit.public))
                .map(unit => {
                    const labels = publicOnly ? unit.labels.filter(label => this._isLabelPublic(label)) : unit.labels;
                    return {
                        unit: publicOnly ? undefined : unit.id,
                        catalogId: this._catalogId(unit.id),
                        status: unit.status,
                        public: unit.public,
                        labels,
                        description: publicOnly ? labels.map(label => this._describeLabel(label)) : undefined
                    };
                })
                .map(entry => Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)))
        };
    }

    history(reference) {
        return this.events
            .filter(event => !reference || event.reference === reference)
            .map(event => clone(event));
    }

    currentAssignment(labelId) {
        const unit = this._unitOfLabel(labelId);
        return {
            label: this._describeLabel(labelId),
            unit: unit ? { id: unit.id, status: unit.status, public: unit.public, labels: unit.labels } : null,
            previousUnits: this.events
                .filter(event => Array.isArray(event.labels) && event.labels.includes(labelId))
                .map(event => ({ at: event.at, action: event.action, reference: event.reference ?? null }))
        };
    }
}

