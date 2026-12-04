import { z } from 'zod';
import { isHttpUrl, isSafeImageUrl } from '@/utils/urlSafety';

export const PRODUCT_NAME_MIN_LENGTH = 2;
export const PRODUCT_NAME_MAX_LENGTH = 100;
export const MAX_COMPONENT_AMOUNT = 1_000;

const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** YouTube video ID from youtube.com/watch?v=ID, youtu.be/ID, or youtube.com/live/ID; null otherwise. */
export function extractYouTubeVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return null;
    }
    let videoId: string | null = null;
    if (u.hostname === 'youtu.be') {
      videoId = u.pathname.slice(1) || null;
    }
    if (u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com')) {
      videoId = u.searchParams.get('v') ?? u.pathname.split('/').pop() ?? null;
    }
    return videoId && YOUTUBE_VIDEO_ID_PATTERN.test(videoId) ? videoId : null;
  } catch {
    // not a valid URL
  }
  return null;
}

// Optional: an unmeasured property is undefined, and stays saveable.
const physicalPropertiesSchema = z.object({
  weight: z.number().positive('Weight must be a positive number').optional(),
  width: z.number().positive('Width must be a positive number').optional(),
  height: z.number().positive('Height must be a positive number').optional(),
  depth: z.number().positive('Depth must be a positive number').optional(),
});

const circularityPropertiesSchema = z.object({
  recyclability: z.string().max(500).nullish(),
  disassemblability: z.string().max(500).nullish(),
  remanufacturability: z.string().max(500).nullish(),
});

// The length caps mirror the server's (VideoBase/ImageBase in the OpenAPI schema): without
// them the form submits happily and the API answers 422 with nothing to point the user at.
const videoSchema = z.object({
  id: z.number().optional(),
  url: z
    .string()
    .url('Invalid video URL')
    .refine(isHttpUrl, { message: 'Video URL must use http or https' }),
  description: z.string().max(500),
  // The backend allows an empty video title; requiring one would block editing such products.
  title: z.string().max(200),
});

const imageSchema = z.object({
  id: z.string().optional(),
  url: z.string().refine(isSafeImageUrl, { message: 'Image URL is not allowed' }),
  thumbnailUrl: z.string().optional(),
  description: z.string().max(500),
});

export const productSchema = z.object({
  id: z.number().optional(),
  parentID: z.number().optional(),
  name: z
    .string()
    .min(
      PRODUCT_NAME_MIN_LENGTH,
      `Product name must be at least ${PRODUCT_NAME_MIN_LENGTH} characters`,
    )
    .max(
      PRODUCT_NAME_MAX_LENGTH,
      `Product name must be at most ${PRODUCT_NAME_MAX_LENGTH} characters`,
    ),
  brand: z.string().optional(),
  model: z.string().optional(),
  description: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  productTypeID: z.number().optional(),
  productTypeName: z.string().optional(),
  productType: z
    .object({ id: z.number(), name: z.string(), description: z.string().nullish() })
    .optional(),
  componentIDs: z.array(z.number()),
  ownerUsername: z.string().optional(),
  physicalProperties: physicalPropertiesSchema,
  circularityProperties: circularityPropertiesSchema,
  images: z.array(imageSchema),
  thumbnailUrl: z.string().optional(),
  videos: z.array(videoSchema),
  ownedBy: z.string(),
  amountInParent: z.number().int().min(1).max(MAX_COMPONENT_AMOUNT).optional(),
  weightConfirmed: z.boolean().optional(),
});

export type ProductFormValues = z.infer<typeof productSchema>;
