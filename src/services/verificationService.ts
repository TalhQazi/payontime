import { Types } from 'mongoose';
import {
  BusinessVerification,
  Organization,
  User,
  Notification,
  AuditLog,
} from '../models/index.js';
import { AppError } from '../middleware/errorHandler.js';
import { VerificationDocType } from '../types/index.js';

export class VerificationService {
  static async submit(
    organizationId: string,
    userId: string,
    documents: Array<{ docType: VerificationDocType; evidenceId: string; notes?: string }>
  ) {
    const org = await Organization.findById(organizationId);
    if (!org) {
      throw new AppError({
        statusCode: 404,
        code: 'ORGANIZATION_NOT_FOUND',
        message: 'Organization not found.',
      });
    }

    if (documents.length === 0) {
      throw new AppError({
        statusCode: 400,
        code: 'DOCUMENTS_REQUIRED',
        message: 'At least one document or file is required.',
      });
    }

    const formattedDocs = documents.map((doc) => ({
      docType: doc.docType,
      evidenceId: new Types.ObjectId(doc.evidenceId),
      status: 'PENDING' as const,
      notes: doc.notes,
    }));

    const existing = await BusinessVerification.findOne({ organizationId: org._id });
    const mergedDocs = existing ? [...existing.documents, ...formattedDocs] : formattedDocs;

    const verification = await BusinessVerification.findOneAndUpdate(
      { organizationId: org._id },
      {
        organizationId: org._id,
        submittedByUserId: new Types.ObjectId(userId),
        documents: mergedDocs,
        status: org.status === 'APPROVED' ? 'VERIFIED' : 'IN_REVIEW',
        reviewNotes:
          org.status === 'APPROVED'
            ? 'Additional documents recorded on verified account.'
            : 'Documents submitted. Pending compliance specialist review.',
      },
      { upsert: true, new: true }
    );

    if (org.status !== 'APPROVED') {
      org.status = 'IN_REVIEW';
      await org.save();
    }

    await AuditLog.create({
      organizationId: org._id,
      userId: new Types.ObjectId(userId),
      action: 'BUSINESS_VERIFICATION_SUBMITTED',
      resource: 'BusinessVerification',
      resourceId: verification._id.toString(),
      details: { addedDocumentCount: documents.length, totalDocuments: mergedDocs.length },
    });

    await Notification.create({
      userId: new Types.ObjectId(userId),
      organizationId: org._id,
      type: 'BUSINESS_VERIFICATION',
      title: 'Documents Uploaded',
      bodyMasked: `${documents.length} verification file(s) received and attached to your business profile.`,
    });

    return verification;
  }

  static async getStatus(organizationId: string) {
    const org = await Organization.findById(organizationId);
    if (!org) {
      throw new AppError({
        statusCode: 404,
        code: 'ORGANIZATION_NOT_FOUND',
        message: 'Organization not found.',
      });
    }

    const verification = await BusinessVerification.findOne({
      organizationId: org._id,
    })
      .populate('documents.evidenceId')
      .sort({ createdAt: -1 });

    return {
      organizationId: org._id.toString(),
      organizationStatus: org.status,
      isApproved: org.status === 'APPROVED',
      verificationDetails: verification
        ? {
            status: verification.status,
            submittedAt: verification.createdAt,
            verifiedAt: verification.verifiedAt,
            reviewNotes: verification.reviewNotes,
            documents: verification.documents,
            rejectionReason: verification.rejectionReason,
          }
        : {
            status: 'NOT_SUBMITTED',
            requirements: [
              'BUSINESS_LICENSE',
              'CERTIFICATE_OF_INCORPORATION',
              'TAX_ID_DOCUMENT',
              'GOVERNMENT_PHOTO_ID',
            ],
          },
    };
  }

  static async listOrganizationsForAdmin(statusFilter?: string) {
    const query: any = {};
    if (statusFilter && statusFilter !== 'ALL') {
      query.status = statusFilter;
    }

    const orgs = await Organization.find(query).sort({ createdAt: -1 }).limit(100);
    const orgIds = orgs.map((o) => o._id);
    const ownerIds = orgs.map((o) => o.ownerId);

    const [owners, verifications] = await Promise.all([
      User.find({ _id: { $in: ownerIds } }),
      BusinessVerification.find({ organizationId: { $in: orgIds } }),
    ]);

    const ownerMap = new Map(owners.map((u) => [u._id.toString(), u]));
    const verMap = new Map(verifications.map((v) => [v.organizationId.toString(), v]));

    return orgs.map((org) => {
      const owner = ownerMap.get(org.ownerId.toString());
      const ver = verMap.get(org._id.toString());
      return {
        id: org._id.toString(),
        name: org.name,
        legalBusinessName: org.legalBusinessName,
        businessType: org.businessType,
        taxIdMasked: `***-**-${(org.taxId || '0000').slice(-4)}`,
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
            }
          : null,
        documentsCount: ver?.documents?.length || 0,
        documents: (ver?.documents || []).map((d) => ({
          docType: d.docType,
          status: d.status,
          notes: d.notes,
        })),
        reviewNotes: ver?.reviewNotes,
        rejectionReason: ver?.rejectionReason,
      };
    });
  }

  static async approve(organizationId: string, reviewerUserId: string) {
    const org = await Organization.findById(organizationId);
    if (!org) {
      throw new AppError({
        statusCode: 404,
        code: 'ORGANIZATION_NOT_FOUND',
        message: 'Organization not found.',
      });
    }

    org.status = 'APPROVED';
    org.isComplianceApproved = true;
    await org.save();

    const verification = await BusinessVerification.findOneAndUpdate(
      { organizationId: org._id },
      {
        $set: {
          organizationId: org._id,
          status: 'VERIFIED',
          verifiedAt: new Date(),
          reviewedBy: new Types.ObjectId(reviewerUserId),
          reviewNotes: 'Identity and organization documentation verified and approved.',
          rejectionReason: undefined,
        },
        $setOnInsert: {
          submittedByUserId: org.ownerId,
          documents: [],
        },
      },
      { upsert: true, new: true }
    );

    await AuditLog.create({
      organizationId: org._id,
      userId: new Types.ObjectId(reviewerUserId),
      action: 'BUSINESS_VERIFICATION_APPROVED',
      resource: 'Organization',
      resourceId: org._id.toString(),
      details: { approvedBy: reviewerUserId },
    });

    await Notification.create({
      userId: org.ownerId,
      organizationId: org._id,
      type: 'BUSINESS_VERIFICATION',
      title: 'Business Verification Approved',
      bodyMasked:
        'Your business verification has been approved. Customer searches and live report publishing are now unlocked.',
    });

    return verification;
  }

  static async reject(organizationId: string, reviewerUserId: string, reason: string) {
    const org = await Organization.findById(organizationId);
    if (!org) {
      throw new AppError({
        statusCode: 404,
        code: 'ORGANIZATION_NOT_FOUND',
        message: 'Organization not found.',
      });
    }

    org.status = 'REJECTED';
    org.isComplianceApproved = false;
    await org.save();

    const verification = await BusinessVerification.findOneAndUpdate(
      { organizationId: org._id },
      {
        $set: {
          organizationId: org._id,
          status: 'REJECTED',
          reviewedBy: new Types.ObjectId(reviewerUserId),
          rejectionReason: reason,
          reviewNotes: reason,
        },
        $setOnInsert: {
          submittedByUserId: org.ownerId,
          documents: [],
        },
      },
      { upsert: true, new: true }
    );

    await Notification.create({
      userId: org.ownerId,
      organizationId: org._id,
      type: 'BUSINESS_VERIFICATION',
      title: 'Verification Needs Attention',
      bodyMasked: `Additional verification information requested: ${reason}`,
    });

    return verification;
  }
}
