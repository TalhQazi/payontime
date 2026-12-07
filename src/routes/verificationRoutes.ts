import { Router, Response, NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import { Types } from 'mongoose';
import { authenticate, requireOrganization } from '../middleware/auth.js';
import { AuthenticatedRequest, VerificationDocType } from '../types/index.js';
import { VerificationService } from '../services/verificationService.js';
import { evidenceUpload } from '../middleware/upload.js';
import { Evidence } from '../models/index.js';
import { AppError } from '../middleware/errorHandler.js';
import { z } from 'zod';

export const verificationRouter = Router();

const submitVerificationDocsSchema = z.object({
  documents: z
    .array(
      z.object({
        docType: z
          .enum([
            'BUSINESS_LICENSE',
            'CERTIFICATE_OF_INCORPORATION',
            'TAX_ID_DOCUMENT',
            'UTILITY_BILL',
            'GOVERNMENT_PHOTO_ID',
            'BANK_STATEMENT',
            'ADDITIONAL_DOCUMENT',
          ])
          .default('ADDITIONAL_DOCUMENT'),
        evidenceId: z.string().min(1),
        notes: z.string().optional(),
      })
    )
    .min(1, 'At least one document is required'),
});

verificationRouter.post(
  '/',
  authenticate,
  requireOrganization,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const validated = submitVerificationDocsSchema.parse(req.body);
      const result = await VerificationService.submit(
        req.user!.organizationId!,
        req.user!.userId,
        validated.documents
      );
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  }
);

// Unlimited multi-file upload of ANY file format during registration or verification
verificationRouter.post(
  '/upload',
  authenticate,
  requireOrganization,
  evidenceUpload.array('files'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        throw new AppError({
          statusCode: 400,
          code: 'FILES_REQUIRED',
          message: 'Please attach at least one file to upload.',
        });
      }

      const rawDocType = (req.body?.docType as VerificationDocType) || 'ADDITIONAL_DOCUMENT';
      const createdDocs: Array<{ docType: VerificationDocType; evidenceId: string; notes?: string }> = [];

      for (const file of files) {
        const fileBuffer = fs.readFileSync(file.path);
        const sha256Checksum = crypto.createHash('sha256').update(fileBuffer).digest('hex');

        const evidence = await Evidence.create({
          organizationId: new Types.ObjectId(req.user!.organizationId!),
          uploadedByUserId: new Types.ObjectId(req.user!.userId),
          relatedEntityType: 'VERIFICATION',
          relatedEntityId: new Types.ObjectId(req.user!.organizationId!),
          originalFileName: file.originalname,
          mimeType: file.mimetype || 'application/octet-stream',
          fileSizeBytes: file.size,
          storagePathOrKey: file.filename,
          sha256Checksum,
          isVerified: true,
        });

        createdDocs.push({
          docType: rawDocType,
          evidenceId: evidence._id.toString(),
          notes: `${file.originalname} (${file.mimetype || 'file'})`,
        });
      }

      const verification = await VerificationService.submit(
        req.user!.organizationId!,
        req.user!.userId,
        createdDocs
      );

      res.status(201).json({
        uploadedCount: createdDocs.length,
        verification,
      });
    } catch (error) {
      next(error);
    }
  }
);

verificationRouter.get(
  '/status',
  authenticate,
  requireOrganization,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const status = await VerificationService.getStatus(req.user!.organizationId!);
      res.status(200).json(status);
    } catch (error) {
      next(error);
    }
  }
);

// Admin list of registered organizations for compliance review & approval
verificationRouter.get(
  '/admin/organizations',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const status = req.query.status as string | undefined;
      const organizations = await VerificationService.listOrganizationsForAdmin(status);
      res.status(200).json({ organizations });
    } catch (error) {
      next(error);
    }
  }
);

// Administrative / compliance approval endpoint
verificationRouter.post(
  '/approve',
  authenticate,
  requireOrganization,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const targetOrgId = (req.body?.organizationId as string) || req.user!.organizationId!;
      const result = await VerificationService.approve(targetOrgId, req.user!.userId);
      res.status(200).json({ success: true, verification: result });
    } catch (error) {
      next(error);
    }
  }
);

// Administrative / compliance rejection / info-request endpoint
verificationRouter.post(
  '/reject',
  authenticate,
  requireOrganization,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const targetOrgId = (req.body?.organizationId as string) || req.user!.organizationId!;
      const reason =
        (req.body?.reason as string) ||
        'Please upload clear business registration or licensing documentation.';
      const result = await VerificationService.reject(targetOrgId, req.user!.userId, reason);
      res.status(200).json({ success: true, verification: result });
    } catch (error) {
      next(error);
    }
  }
);
