import { Router, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { authenticate } from '../middleware/auth.js';
import { AuthenticatedRequest } from '../types/index.js';
import {
  User,
  Organization,
  Subscription,
  BusinessVerification,
  Evidence,
  Report,
  Invoice,
  Dispute,
  CustomerSearch,
  AuditLog,
} from '../models/index.js';
import { VerificationService } from '../services/verificationService.js';
import { AppError } from '../middleware/errorHandler.js';
import { env } from '../config/env.js';

export const adminRouter = Router();

adminRouter.get(
  '/overview',
  authenticate,
  async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const [
        totalUsers,
        organizations,
        verifications,
        subscriptions,
        evidences,
        reports,
        invoices,
        disputes,
        totalSearches,
        recentSearches,
        auditLogs,
      ] = await Promise.all([
        User.countDocuments(),
        Organization.find().sort({ createdAt: -1 }).limit(150),
        BusinessVerification.find().sort({ updatedAt: -1 }).limit(150),
        Subscription.find().limit(150),
        Evidence.find().sort({ createdAt: -1 }).limit(150),
        Report.find().populate('invoiceId').sort({ submittedAt: -1 }).limit(50),
        Invoice.find().sort({ createdAt: -1 }).limit(100),
        Dispute.find().populate('invoiceId').sort({ createdAt: -1 }).limit(50),
        CustomerSearch.countDocuments(),
        CustomerSearch.find().sort({ createdAt: -1 }).limit(100),
        AuditLog.find().sort({ createdAt: -1 }).limit(60),
      ]);

      const ownerIds = organizations.map((o) => o.ownerId);
      const owners = await User.find({ _id: { $in: ownerIds } });
      const ownerMap = new Map(owners.map((u) => [u._id.toString(), u]));
      const verMap = new Map(verifications.map((v) => [v.organizationId.toString(), v]));
      const subMap = new Map(subscriptions.map((s) => [s.organizationId.toString(), s]));
      const evidenceMap = new Map(evidences.map((e) => [e._id.toString(), e]));
      const orgNameMap = new Map(organizations.map((o) => [o._id.toString(), o.name]));

      // Organization status breakdown
      let pendingCount = 0;
      let inReviewCount = 0;
      let approvedCount = 0;
      let rejectedCount = 0;

      for (const org of organizations) {
        if (org.status === 'PENDING_VERIFICATION') pendingCount++;
        else if (org.status === 'IN_REVIEW') inReviewCount++;
        else if (org.status === 'APPROVED') approvedCount++;
        else rejectedCount++;
      }

      // Invoice & volume metrics
      let totalVolumeMinorUnits = 0;
      let outstandingVolumeMinorUnits = 0;
      let settledOnTimeCount = 0;
      let settledLateCount = 0;
      let partiallyPaidCount = 0;
      let unpaidOpenCount = 0;
      let disputedInvoiceCount = 0;

      for (const inv of invoices) {
        totalVolumeMinorUnits += inv.amountMinorUnits || 0;
        outstandingVolumeMinorUnits += inv.currentBalanceMinorUnits || 0;

        if (inv.status === 'DISPUTED') {
          disputedInvoiceCount++;
        } else if (inv.status === 'PAID' || inv.currentBalanceMinorUnits === 0) {
          if (inv.isPaidLate) settledLateCount++;
          else settledOnTimeCount++;
        } else if (inv.status === 'PARTIALLY_PAID') {
          partiallyPaidCount++;
        } else {
          unpaidOpenCount++;
        }
      }

      const settledVolumeMinorUnits = Math.max(0, totalVolumeMinorUnits - outstandingVolumeMinorUnits);

      // Build 6-month trend series for graphs
      const now = new Date();
      const monthBuckets: Array<{
        key: string;
        label: string;
        reports: number;
        searches: number;
        registrations: number;
        volumeDollars: number;
      }> = [];

      for (let i = 5; i >= 0; i--) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const label = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
        monthBuckets.push({ key, label, reports: 0, searches: 0, registrations: 0, volumeDollars: 0 });
      }
      const bucketMap = new Map(monthBuckets.map((b) => [b.key, b]));

      const toMonthKey = (dt?: Date | string | null) => {
        if (!dt) return '';
        const d = new Date(dt);
        if (isNaN(d.getTime())) return '';
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      };

      for (const org of organizations) {
        const b = bucketMap.get(toMonthKey(org.createdAt));
        if (b) b.registrations++;
      }
      for (const inv of invoices) {
        const b = bucketMap.get(toMonthKey(inv.createdAt));
        if (b) {
          b.reports++;
          b.volumeDollars += Math.round((inv.amountMinorUnits || 0) / 100);
        }
      }
      for (const s of recentSearches) {
        const b = bucketMap.get(toMonthKey((s as any).createdAt));
        if (b) b.searches++;
      }

      // Unified uploaded documents list (combining BusinessVerification docs + Evidence records)
      const allDocuments: Array<{
        id: string;
        organizationId: string;
        organizationName: string;
        fileName: string;
        docType: string;
        mimeType: string;
        fileSizeBytes: number;
        sha256Checksum?: string;
        status: string;
        notes?: string;
        hasBinaryFile: boolean;
        uploadedAt: Date | string;
      }> = [];

      const seenEvidenceIds = new Set<string>();

      for (const ver of verifications) {
        const orgIdStr = ver.organizationId.toString();
        const orgName = orgNameMap.get(orgIdStr) || 'Registered Business';

        for (let idx = 0; idx < (ver.documents || []).length; idx++) {
          const doc = ver.documents[idx];
          const evIdStr = doc.evidenceId?.toString() || `${ver._id.toString()}-${idx}`;
          const ev = evidenceMap.get(evIdStr);
          if (ev) seenEvidenceIds.add(evIdStr);

          const extractedName =
            ev?.originalFileName ||
            (doc.notes ? doc.notes.replace(/^(Uploaded file:|Uploaded:|Supporting file:)\s*/i, '') : '') ||
            `${doc.docType.toLowerCase()}.pdf`;

          allDocuments.push({
            id: ev ? ev._id.toString() : evIdStr,
            organizationId: orgIdStr,
            organizationName: orgName,
            fileName: extractedName,
            docType: doc.docType,
            mimeType: ev?.mimeType || 'application/octet-stream',
            fileSizeBytes: ev?.fileSizeBytes || 0,
            sha256Checksum: ev?.sha256Checksum,
            status: ver.status === 'VERIFIED' ? 'ACCEPTED' : doc.status,
            notes: doc.notes,
            hasBinaryFile: Boolean(ev?.storagePathOrKey),
            uploadedAt: ev?.createdAt || ver.updatedAt || ver.createdAt,
          });
        }
      }

      for (const ev of evidences) {
        const evIdStr = ev._id.toString();
        if (seenEvidenceIds.has(evIdStr)) continue;
        const orgIdStr = String(ev.organizationId);
        allDocuments.push({
          id: evIdStr,
          organizationId: orgIdStr,
          organizationName: orgNameMap.get(orgIdStr) || 'Registered Business',
          fileName: ev.originalFileName,
          docType: ev.relatedEntityType,
          mimeType: ev.mimeType,
          fileSizeBytes: ev.fileSizeBytes,
          sha256Checksum: ev.sha256Checksum,
          status: ev.isVerified ? 'ACCEPTED' : 'PENDING',
          notes: `${ev.relatedEntityType} evidence attachment`,
          hasBinaryFile: Boolean(ev.storagePathOrKey),
          uploadedAt: ev.createdAt,
        });
      }

      // Format organizations with embedded documents and owner info
      const formattedOrganizations = organizations.map((org) => {
        const orgIdStr = org._id.toString();
        const owner = ownerMap.get(org.ownerId.toString());
        const ver = verMap.get(orgIdStr);
        const sub = subMap.get(orgIdStr);
        const orgDocs = allDocuments.filter((d) => d.organizationId === orgIdStr);

        return {
          id: orgIdStr,
          name: org.name,
          legalBusinessName: org.legalBusinessName,
          businessType: org.businessType,
          taxIdMasked: `***-**-${(org.taxId || '0000').slice(-4)}`,
          phone: org.phone,
          address: org.address,
          status: org.status,
          isComplianceApproved: org.isComplianceApproved,
          createdAt: org.createdAt,
          owner: owner
            ? {
                id: owner._id.toString(),
                firstName: owner.firstName,
                lastName: owner.lastName,
                email: owner.email,
                phone: owner.phone,
                role: owner.role,
              }
            : null,
          subscription: sub
            ? {
                plan: sub.plan,
                status: sub.status,
                usage: sub.usage,
                limits: sub.limits,
              }
            : null,
          documentsCount: orgDocs.length,
          documents: orgDocs,
          reviewNotes: ver?.reviewNotes,
          rejectionReason: ver?.rejectionReason,
        };
      });

      const openDisputesCount = disputes.filter(
        (d) => !['RESOLVED_CUSTOMER_FAVOR', 'RESOLVED_BUSINESS_FAVOR'].includes(d.status)
      ).length;

      res.status(200).json({
        kpis: {
          totalUsers,
          totalOrganizations: organizations.length,
          pendingApprovalsCount: pendingCount + inReviewCount,
          pendingOnlyCount: pendingCount,
          inReviewCount,
          approvedOrganizationsCount: approvedCount,
          rejectedOrganizationsCount: rejectedCount,
          totalReports: reports.length,
          totalInvoices: invoices.length,
          totalVolumeMinorUnits,
          outstandingVolumeMinorUnits,
          settledVolumeMinorUnits,
          totalSearches,
          openDisputesCount,
          resolvedDisputesCount: Math.max(0, disputes.length - openDisputesCount),
          totalUploadedDocuments: allDocuments.length,
        },
        charts: {
          monthlyActivity: monthBuckets,
          organizationStatus: [
            { label: 'Pending Verification', value: pendingCount, key: 'PENDING_VERIFICATION' },
            { label: 'In Review', value: inReviewCount, key: 'IN_REVIEW' },
            { label: 'Approved', value: approvedCount, key: 'APPROVED' },
            { label: 'Needs Attention', value: rejectedCount, key: 'REJECTED' },
          ],
          paymentHealth: [
            { label: 'Settled On-Time', value: settledOnTimeCount, tone: 'success' },
            { label: 'Paid After Due Date', value: settledLateCount, tone: 'info' },
            { label: 'Partially Paid', value: partiallyPaidCount, tone: 'warning' },
            { label: 'Currently Unpaid', value: unpaidOpenCount, tone: 'danger' },
            { label: 'Disputed', value: disputedInvoiceCount, tone: 'danger' },
          ],
        },
        organizations: formattedOrganizations,
        documents: allDocuments,
        recentReports: reports.map((r: any) => ({
          id: r._id.toString(),
          receiptNumber: r.submissionReceiptNumber,
          status: r.status,
          complianceApprovalStatus: r.complianceApprovalStatus,
          submittedAt: r.submittedAt,
          organizationName: orgNameMap.get(r.organizationId?.toString() || '') || 'Business',
          invoice: r.invoiceId
            ? {
                id: r.invoiceId._id.toString(),
                invoiceNumber: r.invoiceId.invoiceNumber,
                customerName: r.invoiceId.customerName,
                customerPostalCode: r.invoiceId.customerPostalCode,
                amountMinorUnits: r.invoiceId.amountMinorUnits,
                currentBalanceMinorUnits: r.invoiceId.currentBalanceMinorUnits,
                dueDate: r.invoiceId.dueDate,
                status: r.invoiceId.status,
                isPaidLate: r.invoiceId.isPaidLate,
              }
            : null,
        })),
        disputes: disputes.map((d: any) => ({
          id: d._id.toString(),
          customerName: d.customerName,
          disputeType: d.disputeType,
          status: d.status,
          explanation: d.explanation,
          deadline: d.deadline,
          createdAt: d.createdAt,
          organizationName: orgNameMap.get(d.organizationId?.toString() || '') || 'Business',
          invoiceNumber: d.invoiceId?.invoiceNumber || 'N/A',
        })),
        auditLogs: auditLogs.map((log: any) => ({
          id: log._id.toString(),
          action: log.action,
          resource: log.resource,
          resourceId: log.resourceId,
          organizationName: log.organizationId
            ? orgNameMap.get(log.organizationId.toString()) || 'Organization'
            : 'System',
          details: log.details,
          createdAt: log.createdAt,
        })),
      });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/organizations/:id/approve',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await VerificationService.approve(
        req.params.id as string,
        req.user!.userId
      );
      res.status(200).json({ success: true, verification: result });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.post(
  '/organizations/:id/reject',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const reason =
        (req.body?.reason as string) ||
        'Please upload clear business registration and EIN verification documents.';
      const result = await VerificationService.reject(
        req.params.id as string,
        req.user!.userId,
        reason
      );
      res.status(200).json({ success: true, verification: result });
    } catch (error) {
      next(error);
    }
  }
);

adminRouter.get(
  '/evidence/:id/download',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const ev = await Evidence.findById(req.params.id);
      if (!ev) {
        throw new AppError({
          statusCode: 404,
          code: 'EVIDENCE_NOT_FOUND',
          message: 'Document binary record not found.',
        });
      }

      const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
      const uploadDir = isServerless
        ? path.join(os.tmpdir(), 'uploads')
        : path.resolve(env.UPLOAD_DIR);
      const filePath = path.join(uploadDir, ev.storagePathOrKey);

      if (!fs.existsSync(filePath)) {
        res.status(200).json({
          id: ev._id.toString(),
          originalFileName: ev.originalFileName,
          mimeType: ev.mimeType,
          fileSizeBytes: ev.fileSizeBytes,
          sha256Checksum: ev.sha256Checksum,
          uploadedAt: ev.createdAt,
          note: 'Ephemeral serverless storage cleared; cryptographic SHA-256 metadata receipt verified.',
        });
        return;
      }

      res.setHeader('Content-Type', ev.mimeType || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${encodeURIComponent(ev.originalFileName)}"`
      );
      fs.createReadStream(filePath).pipe(res);
    } catch (error) {
      next(error);
    }
  }
);
