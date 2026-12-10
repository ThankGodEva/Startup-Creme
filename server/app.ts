import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import multer from 'multer';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { createClient } from '@supabase/supabase-js';
import { expansionRouter } from '../src/server/expansionRouter';
import { editorialRouter } from '../src/server/editorialRouter';
import { injectDynamicMetaTags } from './meta';
import { generateDynamicSitemap, generateRobotsTxt, generateLlmsTxt } from './sitemap';

// 5 MB Maximum File Size Cap for All Uploads
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;

// Dedicated Rate Limiter for Image Uploads (20 requests per minute per IP / token)
interface UploadRateRecord {
  count: number;
  resetAt: number;
}
const uploadRateLimits = new Map<string, UploadRateRecord>();

function checkUploadRateLimit(identifier: string, limit = 20, windowMs = 60000): { allowed: boolean; remaining: number; retryAfter: number } {
  const now = Date.now();
  let record = uploadRateLimits.get(identifier);
  if (!record || record.resetAt <= now) {
    record = { count: 1, resetAt: now + windowMs };
    uploadRateLimits.set(identifier, record);
    return { allowed: true, remaining: limit - 1, retryAfter: Math.ceil(windowMs / 1000) };
  }
  record.count += 1;
  const retryAfter = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
  if (record.count > limit) {
    return { allowed: false, remaining: 0, retryAfter };
  }
  return { allowed: true, remaining: limit - record.count, retryAfter };
}

type AllowedImageFormat = 'png' | 'jpeg' | 'webp';

/**
 * Validates binary image buffer strictly using magic bytes.
 * Never trusts caller-supplied Content-Type or file extensions.
 */
function detectAllowedImageMagicBytes(buf: Buffer): AllowedImageFormat | null {
  if (!buf || buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 && // P
    buf[2] === 0x4e && // N
    buf[3] === 0x47 && // G
    buf[4] === 0x0d && // \r
    buf[5] === 0x0a && // \n
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG: FF D8 FF
  if (
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return 'jpeg';
  }

  // WebP: RIFF (bytes 0-3) and WEBP (bytes 8-11)
  if (
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 && // F
    buf[8] === 0x57 && // W
    buf[9] === 0x45 && // E
    buf[10] === 0x42 && // B
    buf[11] === 0x50    // P
  ) {
    return 'webp';
  }

  return null;
}

/**
 * Detects SVG or XML payload signatures to prevent SVG-based XSS attacks.
 */
function containsSvgOrXml(buf: Buffer): boolean {
  if (!buf || buf.length === 0) return false;
  const sample = buf.slice(0, 1024).toString('utf8').toLowerCase();
  return (
    sample.includes('<svg') ||
    sample.includes('<?xml') ||
    sample.includes('xmlns="http://www.w3.org/2000/svg"') ||
    sample.includes('<!doctype svg')
  );
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_SIZE_BYTES, // Hard 5MB limit
  },
});

function getR2Config() {
  const getEnv = (...keys: string[]) => {
    for (const k of keys) {
      const val = process.env[k];
      if (val && typeof val === 'string' && val.trim().length > 0) {
        return val.trim().replace(/^["']|["']$/g, '');
      }
    }
    return '';
  };

  const rawAccountId = getEnv(
    'R2_ACCOUNT_ID',
    'CLOUDFLARE_R2_ACCOUNT_ID',
    'CLOUDFLARE_ACCOUNT_ID',
    'CF_R2_ACCOUNT_ID',
    'CF_ACCOUNT_ID',
    'VITE_R2_ACCOUNT_ID',
    'VITE_CLOUDFLARE_R2_ACCOUNT_ID'
  );

  const accountId = rawAccountId
    .replace(/^https?:\/\//i, '')
    .replace(/\.r2\.cloudflarestorage\.com.*$/i, '')
    .replace(/\/.*$/, '')
    .trim();

  const accessKeyId = getEnv(
    'R2_ACCESS_KEY_ID',
    'CLOUDFLARE_R2_ACCESS_KEY_ID',
    'CF_R2_ACCESS_KEY_ID',
    'R2_ACCESS_KEY',
    'VITE_R2_ACCESS_KEY_ID',
    'VITE_CLOUDFLARE_R2_ACCESS_KEY_ID'
  );

  const secretAccessKey = getEnv(
    'R2_SECRET_ACCESS_KEY',
    'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
    'CF_R2_SECRET_ACCESS_KEY',
    'R2_SECRET_KEY',
    'R2_SECRET',
    'VITE_R2_SECRET_ACCESS_KEY',
    'VITE_CLOUDFLARE_R2_SECRET_ACCESS_KEY'
  );

  const bucketName = getEnv(
    'R2_BUCKET_NAME',
    'CLOUDFLARE_R2_BUCKET_NAME',
    'CF_R2_BUCKET_NAME',
    'R2_BUCKET',
    'CF_R2_BUCKET',
    'VITE_R2_BUCKET_NAME',
    'VITE_CLOUDFLARE_R2_BUCKET_NAME'
  );

  const publicUrl = getEnv(
    'R2_PUBLIC_URL',
    'CLOUDFLARE_R2_PUBLIC_URL',
    'CF_R2_PUBLIC_URL',
    'R2_PUBLIC_DOMAIN',
    'R2_DOMAIN',
    'VITE_R2_PUBLIC_URL',
    'VITE_CLOUDFLARE_R2_PUBLIC_URL'
  );

  const isConfigured = Boolean(accountId && accessKeyId && secretAccessKey && bucketName);

  return { accountId, accessKeyId, secretAccessKey, bucketName, publicUrl, isConfigured };
}

export interface CreateAppOptions {
  serveHtml?: boolean;
}

/**
 * Express Application Factory
 * Creates and configures the authoritative Express API runtime for StartupCrème.
 * Can be imported by local standalone server (server.ts), test suites, or Vercel serverless adapter (api/index.ts).
 */
export function createApp(options?: CreateAppOptions): express.Express {
  const app = express();

  app.use(express.json({ limit: '10mb' }));

  // Vercel / Cloud Run rewrite normalization middleware:
  // When Vercel rewrites requests to /api, Vercel sets req.url to /api while placing
  // the requested path in x-matched-path or x-forwarded-uri.
  // We only normalize when the incoming request was routed to /api or /api/.
  app.use((req, res, next) => {
    const isVercelApiRoute = req.url === '/api' || req.url === '/api/' || req.path === '/api' || req.path === '/api/';
    if (isVercelApiRoute) {
      const rawMatched = (
        req.headers['x-matched-path'] ||
        req.headers['x-forwarded-uri'] ||
        req.headers['x-original-url'] ||
        req.headers['x-rewrite-url']
      ) as string | undefined;

      if (rawMatched && typeof rawMatched === 'string') {
        const cleanMatched = rawMatched.split('?')[0];
        if (cleanMatched && cleanMatched !== '/api' && cleanMatched !== '/api/') {
          const queryPart = req.url.includes('?') ? '?' + req.url.split('?')[1] : '';
          req.url = cleanMatched + queryPart;
        }
      }
    }
    next();
  });

  // Standard Security Headers (defense-in-depth across direct and edge requests)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    next();
  });

  // Protective Method-Validation Guard Middleware:
  // Intercepts incoming requests on non-API routes and instantly rejects any unexpected
  // POST, PUT, DELETE, or PATCH spam targeting frontend pages or asset routes
  // (e.g., WordPress scanner bots hitting /index.php or /).
  // Non-API routes strictly only permit GET, HEAD, and OPTIONS.
  app.use((req, res, next) => {
    const method = req.method ? req.method.toUpperCase() : 'GET';
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }

    // Determine normalized request path
    const rawMatched = (
      req.headers['x-matched-path'] ||
      req.headers['x-forwarded-uri'] ||
      req.headers['x-original-url'] ||
      req.headers['x-rewrite-url']
    ) as string | undefined;

    const candidatePath = (rawMatched ? rawMatched.split('?')[0] : (req.path || req.url.split('?')[0] || '')).toLowerCase();

    // Check if the route is a legitimate API endpoint
    const isApiRoute =
      candidatePath === '/api' ||
      candidatePath.startsWith('/api/') ||
      candidatePath === '/upload-image' ||
      candidatePath.startsWith('/editorial') ||
      candidatePath === '/health' ||
      candidatePath === '/auth/profile';

    if (isApiRoute) {
      return next();
    }

    // Instantly reject unexpected mutating methods on frontend or asset routes
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    return res.status(405).json({
      error: 'Method Not Allowed',
      message: `HTTP method ${method} is not allowed on non-API route '${candidatePath}'. Non-API routes only accept GET, HEAD, and OPTIONS requests.`,
      allowedMethods: ['GET', 'HEAD', 'OPTIONS'],
    });
  });

  // Static uploads directory middleware (safe creation for serverless / read-only filesystems)
  const uploadsDir = path.join(process.cwd(), 'public', 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    try {
      fs.mkdirSync(uploadsDir, { recursive: true });
    } catch {
      // Ignored if filesystem is read-only (e.g. serverless environments)
    }
  }
  app.use('/uploads', express.static(uploadsDir));

  // --------------------------------------------------------------------
  // Core API Routes (registered with both /api/* and root-relative paths
  // to ensure robust handling across Vercel rewrites and direct calls)
  // --------------------------------------------------------------------

  // 0. Base API index
  app.get(['/api', '/api/'], (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.json({
      status: 'ok',
      service: 'StartupCrème Operational Platform',
      version: '1.0.0',
      routes: [
        '/api/health',
        '/api/auth/profile',
        '/api/upload-image'
      ]
    });
  });

  // 1. System Health check
  app.get(['/api/health', '/health'], (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.json({ status: 'ok' });
  });

  // 2. User Profile & Role Synchronization API (authoritatively resolves user/admin role via service_role)
  app.get(['/api/auth/profile', '/auth/profile'], async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or invalid Authorization header' });
    }

    const token = authHeader.substring(7).trim();
    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY || '';
    const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';

    if (!supabaseUrl || (!serviceRoleKey && !anonKey)) {
      return res.status(503).json({ error: 'Database not configured' });
    }

    try {
      // 1. Verify user JWT token with Supabase Auth
      const authClient = createClient(supabaseUrl, anonKey || serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false }
      });
      const { data: { user }, error: authError } = await authClient.auth.getUser(token);

      if (authError || !user) {
        return res.status(401).json({ error: 'Invalid or expired auth token', details: authError?.message });
      }

      const email = (user.email || '').trim().toLowerCase();
      const userId = user.id;

      // 2. Query startupcreme.users using service_role to bypass RLS
      const adminClient = createClient(supabaseUrl, serviceRoleKey || anonKey, {
        db: { schema: 'startupcreme' },
        auth: { persistSession: false, autoRefreshToken: false }
      });

      let dbUser: any = null;
      // Check by user ID first
      const { data: byId } = await adminClient
        .from('users')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (byId) {
        dbUser = byId;
      } else if (email) {
        // Fallback check by email (handles pre-seeded admin accounts or ID updates)
        const { data: byEmail } = await adminClient
          .from('users')
          .select('*')
          .ilike('email', email)
          .maybeSingle();

        if (byEmail) {
          dbUser = byEmail;
          // If seeded user had a placeholder ID, update it to the real Supabase Auth UUID
          if (serviceRoleKey && byEmail.id !== userId) {
            await adminClient
              .from('users')
              .update({ id: userId, updated_at: new Date().toISOString() })
              .eq('email', byEmail.email);
            dbUser.id = userId;
          }
        }
      }

      // If user still not in DB, provision them
      if (!dbUser) {
        const metadataRole = (user.user_metadata?.role as 'admin' | 'user') || 'user';
        const fullName = user.user_metadata?.full_name || email.split('@')[0] || 'User';
        const avatarUrl = user.user_metadata?.avatar_url || `https://picsum.photos/seed/${encodeURIComponent(email)}/100/100`;

        const { data: insertedUser } = await adminClient
          .from('users')
          .insert({
            id: userId,
            email: email,
            full_name: fullName,
            avatar_url: avatarUrl,
            role: metadataRole
          })
          .select('*')
          .single();

        dbUser = insertedUser || {
          id: userId,
          email,
          full_name: fullName,
          avatar_url: avatarUrl,
          role: metadataRole
        };
      }

      const role = (dbUser.role || 'user').trim().toLowerCase() === 'admin' ? 'admin' : 'user';

      // Keep user_metadata in sync in Supabase Auth if service_role is present
      if (serviceRoleKey && user.user_metadata?.role !== role) {
        const masterClient = createClient(supabaseUrl, serviceRoleKey);
        masterClient.auth.admin.updateUserById(userId, {
          user_metadata: { ...user.user_metadata, role }
        }).catch(() => {});
      }

      return res.json({
        id: dbUser.id || userId,
        email: dbUser.email || email,
        full_name: dbUser.full_name || user.user_metadata?.full_name || email.split('@')[0],
        avatar_url: dbUser.avatar_url || user.user_metadata?.avatar_url,
        role: role,
        reputation: dbUser.reputation || 100,
        badge: dbUser.badge || (role === 'admin' ? 'Founder' : 'Contributor'),
        created_at: dbUser.created_at || user.created_at
      });
    } catch (err: any) {
      console.error('[AuthProfile API] Error resolving profile:', err);
      return res.status(500).json({ error: 'Internal error resolving user profile' });
    }
  });

  // 3. Growth & Product Expansion Modules API (/api/directory, /api/markets/rates, /api/careers, /api/webhooks/n8n/rates, /api/events/webhook)
  app.use('/api', expansionRouter);

  // 3b. Editorial Draft Ingestion API (/api/editorial/drafts)
  app.use(['/api/editorial', '/editorial'], editorialRouter);

  // 4. Dynamic XML Sitemap for Search Engines & AI Discoverability
  app.get(['/sitemap.xml', '/sitemap', '/sitemap_index.xml'], async (req, res) => {
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    res.setHeader('X-Robots-Tag', 'noindex');

    try {
      let host = req.get('x-forwarded-host') || req.get('host') || 'www.startupcreme.com';
      if (!host.includes('startupcreme.com')) {
        host = 'www.startupcreme.com';
      }
      let protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
      if (host.includes('startupcreme.com')) {
        protocol = 'https';
      }
      const baseUrl = `${protocol}://${host}`;

      const xml = await generateDynamicSitemap(baseUrl);
      return res.status(200).send(xml);
    } catch (err) {
      console.error('Sitemap generation error, serving static sitemap.xml fallback:', err);
      const fallbackPath = path.resolve(process.cwd(), 'public', 'sitemap.xml');
      if (fs.existsSync(fallbackPath)) {
        return res.status(200).sendFile(fallbackPath);
      }
      return res.status(500).send('Error generating sitemap');
    }
  });

  // 5. Dynamic robots.txt (Googlebot, Bingbot, explicit AI crawlers)
  app.get(['/robots.txt', '/robots'], (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');

    let host = req.get('x-forwarded-host') || req.get('host') || 'www.startupcreme.com';
    if (!host.includes('startupcreme.com')) {
      host = 'www.startupcreme.com';
    }
    let protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
    if (host.includes('startupcreme.com')) {
      protocol = 'https';
    }
    const baseUrl = `${protocol}://${host}`;

    const robots = generateRobotsTxt(baseUrl);
    return res.status(200).send(robots);
  });

  // 5b. Dynamic llms.txt (AI Agent Context Specification)
  app.get(['/llms.txt', '/llms'], async (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');

    let host = req.get('x-forwarded-host') || req.get('host') || 'www.startupcreme.com';
    if (!host.includes('startupcreme.com')) {
      host = 'www.startupcreme.com';
    }
    let protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
    if (host.includes('startupcreme.com')) {
      protocol = 'https';
    }
    const baseUrl = `${protocol}://${host}`;

    try {
      const llms = await generateLlmsTxt(baseUrl);
      return res.status(200).send(llms);
    } catch (llmErr) {
      console.warn('llms.txt generation error, serving static fallback:', llmErr);
      const fallbackPath = path.resolve(process.cwd(), 'public', 'llms.txt');
      if (fs.existsSync(fallbackPath)) {
        return res.status(200).sendFile(fallbackPath);
      }
      return res.status(500).send('Error generating llms.txt');
    }
  });

  // 6. Cloudflare R2 Image Upload (with server local storage fallback)
  // Hardened Security: Supabase JWT auth, 5MB cap, magic bytes (PNG/JPEG/WebP), SVG rejection, randomised filenames, rate limiting.
  const handleMulterUpload = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    upload.single('image')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE' || err.message?.includes('File too large')) {
          return res.status(413).json({
            success: false,
            error: 'Payload Too Large: Image size exceeds maximum limit of 5 MB.',
            code: 'PAYLOAD_TOO_LARGE',
          });
        }
        return res.status(400).json({ success: false, error: `Upload error: ${err.message}` });
      }
      next();
    });
  };

  app.post(['/api/upload-image', '/upload-image'], handleMulterUpload, async (req, res) => {
    try {
      // 1. Rate Limiting Check (20 requests per minute)
      const clientIdentifier = (
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.ip ||
        'unknown_client'
      );
      const rateCheck = checkUploadRateLimit(clientIdentifier, 20, 60000);
      res.setHeader('X-RateLimit-Limit', '20');
      res.setHeader('X-RateLimit-Remaining', String(rateCheck.remaining));
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', String(rateCheck.retryAfter));
        return res.status(429).json({
          success: false,
          error: 'Too Many Requests: Image upload rate limit exceeded. Maximum 20 uploads per minute.',
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfter: rateCheck.retryAfter,
        });
      }

      // 2. Authentication: Require valid Supabase JWT with role 'authenticated'
      const authHeader = req.headers.authorization;
      if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Missing or invalid Authorization Bearer header with Supabase JWT.',
          code: 'UNAUTHORIZED',
        });
      }

      const token = authHeader.slice(7).trim();
      if (!token) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Empty bearer token provided.',
          code: 'UNAUTHORIZED',
        });
      }

      const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
      const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY || '';

      if (!supabaseUrl || (!anonKey && !serviceRoleKey)) {
        return res.status(503).json({
          success: false,
          error: 'Service Unavailable: Supabase authentication client not configured.',
          code: 'AUTH_UNAVAILABLE',
        });
      }

      const authClient = createClient(supabaseUrl, anonKey || serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });

      const { data: { user }, error: authError } = await authClient.auth.getUser(token);
      if (authError || !user || !user.id || user.role !== 'authenticated') {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Invalid or expired Supabase authentication session. Role "authenticated" required.',
          code: 'INVALID_TOKEN',
        });
      }

      // 3. Extract Image Buffer and Validate Format
      let fileBuffer: Buffer;
      if (req.file) {
        fileBuffer = req.file.buffer;
      } else if (req.body?.dataUrl && typeof req.body.dataUrl === 'string') {
        const match = req.body.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) {
          return res.status(400).json({ success: false, error: 'Invalid dataUrl format in request body.' });
        }
        fileBuffer = Buffer.from(match[2], 'base64');
      } else {
        return res.status(400).json({ success: false, error: 'No image file or dataUrl provided in request.' });
      }

      // 4. Hard 5 MB File Size Cap Check
      if (fileBuffer.length > MAX_IMAGE_SIZE_BYTES) {
        return res.status(413).json({
          success: false,
          error: 'Payload Too Large: Image size exceeds maximum limit of 5 MB.',
          code: 'PAYLOAD_TOO_LARGE',
        });
      }

      // 5. Strict SVG / XML Rejection (Prevent SVG-based XSS attacks)
      if (containsSvgOrXml(fileBuffer)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid file format: SVG files are strictly prohibited due to security risks (XSS).',
          code: 'SVG_REJECTED',
        });
      }

      // 6. Magic Bytes Verification (PNG / JPEG / WebP only)
      const format = detectAllowedImageMagicBytes(fileBuffer);
      if (!format) {
        return res.status(400).json({
          success: false,
          error: 'Invalid file format: Only valid PNG, JPEG, and WebP images are allowed. Binary magic bytes verification failed.',
          code: 'INVALID_IMAGE_FORMAT',
        });
      }

      let fileMime = format === 'jpeg' ? 'image/jpeg' : format === 'png' ? 'image/png' : 'image/webp';
      let fileExt = format === 'jpeg' ? '.jpg' : format === 'png' ? '.png' : '.webp';

      // Ensure universal compatibility for social previews by converting WebP to high-quality JPEG
      try {
        const sharp = (await import('sharp')).default;
        if (format === 'webp') {
          fileBuffer = await sharp(fileBuffer).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
          fileMime = 'image/jpeg';
          fileExt = '.jpg';
        }
      } catch (sharpErr) {
        console.warn('[Sharp] Upload conversion warning:', sharpErr);
      }

      // 7. Randomise stored filenames with cryptographically secure UUID
      const randomUuid = crypto.randomUUID();
      const safeFilename = `${Date.now()}-${randomUuid}${fileExt}`;
      const objectKey = `articles/${safeFilename}`;

      const r2Config = getR2Config();

      const saveLocally = () => {
        try {
          const articleUploadsDir = path.join(process.cwd(), 'public', 'uploads', 'articles');
          if (!fs.existsSync(articleUploadsDir)) {
            fs.mkdirSync(articleUploadsDir, { recursive: true });
          }
          const localFilePath = path.join(articleUploadsDir, safeFilename);
          fs.writeFileSync(localFilePath, fileBuffer);
          return `/uploads/articles/${safeFilename}`;
        } catch (fsErr) {
          console.warn('[Storage] Read-only filesystem detected, falling back to base64 data URI:', fsErr);
          return `data:${fileMime};base64,${fileBuffer.toString('base64')}`;
        }
      };

      if (!r2Config.isConfigured) {
        const localUrl = saveLocally();
        return res.json({
          success: true,
          url: localUrl,
          key: objectKey,
          storage: 'local',
          message: 'Saved to server storage. (To route uploads to Cloudflare R2 CDN, configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME in Settings).',
        });
      }

      // Construct S3Client for Cloudflare R2
      try {
        const endpoint = `https://${r2Config.accountId}.r2.cloudflarestorage.com`;
        const s3Client = new S3Client({
          region: 'auto',
          endpoint,
          credentials: {
            accessKeyId: r2Config.accessKeyId,
            secretAccessKey: r2Config.secretAccessKey,
          },
        });

        const command = new PutObjectCommand({
          Bucket: r2Config.bucketName,
          Key: objectKey,
          Body: fileBuffer,
          ContentType: fileMime,
          CacheControl: 'public, max-age=31536000, immutable',
        });

        await s3Client.send(command);

        let imageUrl = '';
        if (r2Config.publicUrl) {
          let cleanPublicUrl = r2Config.publicUrl.replace(/\/+$/, '');
          if (!/^https?:\/\//i.test(cleanPublicUrl)) {
            cleanPublicUrl = `https://${cleanPublicUrl}`;
          }
          imageUrl = `${cleanPublicUrl}/${objectKey}`;
        } else {
          imageUrl = `https://${r2Config.bucketName}.${r2Config.accountId}.r2.cloudflarestorage.com/${objectKey}`;
        }

        console.log('Successfully uploaded image to Cloudflare R2:', imageUrl);
        return res.json({
          success: true,
          url: imageUrl,
          key: objectKey,
          storage: 'r2',
          message: 'Successfully uploaded to Cloudflare R2',
        });
      } catch (r2Err: any) {
        console.warn('Cloudflare R2 upload error, using server local storage fallback:', r2Err);
        const localUrl = saveLocally();
        return res.json({
          success: true,
          url: localUrl,
          key: objectKey,
          storage: 'local',
          message: `R2 Upload warning (${r2Err?.message || 'Error communicating with R2'}). Saved to server local storage as fallback.`,
          r2Error: r2Err?.message,
        });
      }
    } catch (err: any) {
      console.error('Fatal error during image upload:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to process image upload.',
      });
    }
  });

  // 6b. Public Article Cover Image Endpoint (serves or redirects to public cover image for social crawlers)
  app.get([
    '/api/posts/:slug/cover.png',
    '/api/posts/:slug/cover',
    '/api/posts/:id/cover.png',
    '/api/posts/:id/cover'
  ], async (req, res) => {
    try {
      const slugOrId = req.params.slug || req.params.id;
      if (!slugOrId) return res.status(404).send('Not found');

      const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
      const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
      if (!supabaseUrl || !supabaseKey) {
        return res.redirect(302, 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&q=80&w=1200&h=630');
      }

      const client = createClient(supabaseUrl, supabaseKey);
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slugOrId);

      let query = client.schema('startupcreme').from('posts').select('id, slug, cover_image');
      if (isUuid) {
        query = query.eq('id', slugOrId);
      } else {
        query = query.ilike('slug', slugOrId);
      }
      const { data: posts } = await query.limit(1);
      const post = posts?.[0];

      if (!post || !post.cover_image) {
        return res.redirect(302, 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&q=80&w=1200&h=630');
      }

      if (post.cover_image.startsWith('http://') || post.cover_image.startsWith('https://')) {
        return res.redirect(302, post.cover_image);
      }

      if (post.cover_image.startsWith('data:image/')) {
        const match = post.cover_image.match(/^data:([^;]+);base64,(.+)$/);
        if (match) {
          const mimeType = match[1];
          const buffer = Buffer.from(match[2], 'base64');
          res.setHeader('Content-Type', mimeType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return res.status(200).send(buffer);
        }
      }

      return res.redirect(302, 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&q=80&w=1200&h=630');
    } catch (err) {
      console.error('Error serving cover image:', err);
      res.redirect(302, 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&q=80&w=1200&h=630');
    }
  });

  // --------------------------------------------------------------------
  // Canonical Legal Page Redirects (301 Permanent)
  // Unifies legacy /:locale/privacy, /:locale/terms, and alias URLs
  // to /privacy and /terms to prevent duplicate canonical indexing errors.
  // --------------------------------------------------------------------
  app.get(
    [
      '/:locale/privacy',
      '/:locale/privacy-policy',
      '/privacy-policy',
      '/:locale/terms',
      '/:locale/terms-of-service',
      '/:locale/terms-of-editorial-service',
      '/terms-of-service',
      '/terms-of-editorial-service',
    ],
    (req, res, next) => {
      const parts = (req.path || '').toLowerCase().split('/').filter(Boolean);
      const validLocales = ['en-us', 'en-gb', 'de-de', 'ja-jp', 'fr-fr', 'es-es', 'pt-br'];
      if (parts.length === 2 && !validLocales.includes(parts[0])) {
        return next();
      }
      const last = parts[parts.length - 1];
      if (last === 'privacy' || last === 'privacy-policy') {
        return res.redirect(301, '/privacy');
      }
      if (last === 'terms' || last === 'terms-of-service' || last === 'terms-of-editorial-service') {
        return res.redirect(301, '/terms');
      }
      return next();
    }
  );

  // --------------------------------------------------------------------
  // Dynamic HTML & Open Graph Social Metadata Delivery
  // Intercepts all non-API page requests to inject article-specific
  // Open Graph, Twitter Cards, Schema.org JSON-LD, and SSR hydration data.
  // --------------------------------------------------------------------
  if (options?.serveHtml !== false) {
    const distPath = path.join(process.cwd(), 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath, { index: false }));
    }

    const loadHtmlTemplate = (): string => {
      const candidates = [
        path.join(process.cwd(), 'dist', 'index.html'),
        path.join(process.cwd(), 'index.html'),
        path.join(process.cwd(), 'public', 'index.html'),
      ];
      for (const p of candidates) {
        try {
          if (fs.existsSync(p)) return fs.readFileSync(p, 'utf-8');
        } catch {
          // ignore
        }
      }
      return `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>StartupCrème</title></head><body><div id="root"></div></body></html>`;
    };

    app.get('*', async (req, res, next) => {
      const activePath = (req.url || req.path).split('?')[0].toLowerCase();
      // Skip API endpoints, sitemaps, robots, llms.txt, or static asset extensions
      if (
        activePath.startsWith('/api') ||
        activePath === '/sitemap.xml' ||
        activePath === '/sitemap' ||
        activePath === '/sitemap_index.xml' ||
        activePath === '/robots.txt' ||
        activePath === '/llms.txt' ||
        /\.(js|jsx|ts|tsx|mjs|cjs|css|png|jpg|jpeg|gif|svg|ico|webp|woff|woff2|ttf|eot|json|map|wasm)$/i.test(activePath)
      ) {
        return next();
      }

      try {
        const template = loadHtmlTemplate();
        let host = (req.headers['x-forwarded-host'] || req.headers['host'] || 'www.startupcreme.com') as string;
        if (Array.isArray(host)) host = host[0];
        let protocol = (req.headers['x-forwarded-proto'] || req.protocol || 'https') as string;
        if (Array.isArray(protocol)) protocol = protocol[0];

        const targetUrl = req.url || req.originalUrl;
        const dynamicHtml = await injectDynamicMetaTags(template, targetUrl, host, protocol);

        const isDev = process.env.NODE_ENV !== 'production';
        res.status(200).set({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': isDev ? 'no-cache, no-store, must-revalidate' : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        }).send(dynamicHtml);
      } catch (err) {
        console.error('[SEO Render] Error rendering dynamic metadata:', err);
        next(err);
      }
    });
  }

  return app;
}

let defaultAppInstance: express.Express | null = null;

export function getApp(): express.Express {
  if (!defaultAppInstance) {
    defaultAppInstance = createApp();
  }
  return defaultAppInstance;
}

export const app = ((req: express.Request, res: express.Response, next: express.NextFunction) => {
  return getApp()(req, res, next);
}) as unknown as express.Express;

export default app;
