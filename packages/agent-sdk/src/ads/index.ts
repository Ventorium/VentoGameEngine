/**
 * 广告点位声明数据层（`services/ads.json`）的解析与校验导出。
 */

export {
  ADS_PLACEMENT_ID_PATTERN,
  ADS_SCHEMA_ID,
  SERVICES_ADS_PATH,
  parseAdsConfig,
  validateAdsConfig,
} from './config';
export type {
  AdsConfig,
  AdsFrequencyCap,
  AdsPlacementDeclaration,
  AdsPlacementType,
  AdsRewardDeclaration,
  AdsRewardGrantPolicy,
  ParseAdsConfigResult,
} from './config';
