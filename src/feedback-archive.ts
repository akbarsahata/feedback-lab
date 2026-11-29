import { sha256Hex } from './upload';

/**
 * Restricted feedback archive keys. Raw provider bytes live in R2 and are
 * addressed by trusted IDs only; filenames and metadata never carry payloads.
 */
export const ORDINARY_UNUSABLE_PREFIX = 'ordinary-unusable';
export const STUDY_PREFIX = 'study';

export function studyRequestKey(revisionId: string, attemptId: string): string {
  return `${STUDY_PREFIX}/${revisionId}/${attemptId}/request.json`;
}

export function studyUnusableResponseKey(revisionId: string, attemptId: string): string {
  return `${STUDY_PREFIX}/${revisionId}/${attemptId}/unusable-response.body`;
}

export function ordinaryUnusableResponseKey(attemptId: string): string {
  return `${ORDINARY_UNUSABLE_PREFIX}/${attemptId}/response.body`;
}

/**
 * Writes exact bytes and returns their checksum. A null put result means the
 * object was not stored; callers treat that as an archive failure.
 */
export async function putArchiveObject(
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
): Promise<string> {
  const stored = await bucket.put(key, bytes);
  if (stored === null) throw new Error('The archive object was not stored.');
  return sha256Hex(bytes);
}
