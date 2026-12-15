/**
 * UID 注册表层（`.vento/uids.json`，ADR-0014 §3）。
 */

export { generateUid, isValidUidPath, UidRegistry } from './registry';
export type {
  OrphanReport,
  UidEntry,
  UidError,
  UidErrorCode,
  UidResult,
  UidTableDocument,
} from './registry';
