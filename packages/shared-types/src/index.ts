export type { NetworkManifest } from "./network.js";

export type { AuthorLinks, AuthorProfile, SiteAuthorAssignment } from "./author.js";

export type {
  CustomTrackingScript,
  TrackingConfig,
} from "./tracking.js";

export type {
  ScriptEntry,
  AdPlacementSizes,
  AdPlacement,
  InterstitialTrigger,
  InterstitialFrequency,
  InterstitialPageType,
  InterstitialConfig,
  AdsConfig,
} from "./ads.js";

export type {
  ArticleType,
  ArticleScript,
  ArticleScriptPosition,
  ArticleVideo,
  ArticleVideoPosition,
  ArticleFrontmatter,
  QualityScoreBreakdown,
} from "./article.js";

export type {
  QualityWeights,
  PublishSchedule,
  SiteBrief,
  PreviewPageConfig,
  CategoryConfig,
  SidebarWidget,
  SidebarConfig,
  SearchConfig,
  ThemeConfig,
  ResolvedThemeConfig,
  ScriptsConfig,
  HeroLayoutConfig,
  MustReadsLayoutConfig,
  SidebarTopicsConfig,
  LoadMoreConfig,
  LayoutConfig,
  ResolvedLayoutConfig,
  OrgConfig,
  GroupConfig,
  SiteConfig,
  ResolvedConfig,
  ConsentConfig,
  ResolvedConsentConfig,
  DeepPartial,
  TopicV2,
  TopicV2Source,
  TopicV2Schedule,
} from "./config.js";

export { LAYOUT_DEFAULTS } from "./config.js";

export type {
  AdPlaceholderHeights,
  OverrideConfig,
  InlineAdConfig,
  SimpleMergeMode,
  ScriptsMergeMode,
  AdsConfigMergeMode,
  AdsTxtMergeMode,
  MergeMode,
} from "./monetization.js";

export type {
  GridStoryMode,
  GridExternalStoryMode,
  ExternalStoryRecord,
  ExternalIndexEntry,
  ExternalBundleIndex,
  GridTopic,
  ResolvedGridTopic,
  GridPin,
  GridHiddenStory,
  GridConfig,
  ResolvedGridConfig,
  GridCardConfig,
  ResolvedGridCardConfig,
  NetworkDirectorySite,
  NetworkDirectory,
  GridSummaryRecord,
  GridSummaryStatus,
  GridExclusionReason,
  GridSourceStatus,
  GridPoolItem,
  GridInactivePin,
  GridPoolResponse,
} from "./grid.js";
export { GRID_DEFAULTS, GRID_CARD_DEFAULTS, GRID_CARD_OPTIONS } from "./grid.js";
export { topicSlug, articleBelongsToTopic } from "./topic-match.js";
