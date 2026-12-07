import multer from 'multer';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import { env } from '../config/env.js';

// Support serverless (e.g. Vercel, AWS Lambda) where root filesystem is read-only
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const uploadDir = isServerless
  ? path.join(os.tmpdir(), 'uploads')
  : path.resolve(env.UPLOAD_DIR);

try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
} catch {
  // Gracefully handle read-only environments
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
    } catch {}
    cb(null, uploadDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueName = `${uuidv4()}${ext}`;
    cb(null, uniqueName);
  },
});

// Unrestricted file upload: accepts any file format and unlimited file count
export const evidenceUpload = multer({
  storage,
  limits: {
    fileSize: Math.max(env.MAX_FILE_SIZE_BYTES, 100 * 1024 * 1024), // Up to 100MB per file
  },
  fileFilter: (_req, _file, cb) => {
    cb(null, true);
  },
});
