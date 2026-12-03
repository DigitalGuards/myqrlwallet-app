export interface ManifestAttributes {
  $?: Record<string, string>;
  'intent-filter'?: {
    action?: { $?: Record<string, string> }[];
    category?: { $?: Record<string, string> }[];
  }[];
}

export interface ManifestLike {
  manifest?: { application?: { activity?: ManifestAttributes[] }[] };
}

export function withAlwaysHiddenState(current: string | undefined): string;
export function applyToManifest(manifest: ManifestLike): ManifestLike;
