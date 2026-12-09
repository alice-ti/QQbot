export interface WebSearchRequest {
  query: string;
  count: number;
  originalQuestion?: string;
  signal?: AbortSignal;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  summary?: string;
  source?: string;
  publishedAt?: string;
  score?: number;
}

export interface WebSearchProvider {
  readonly name: string;
  isConfigured(): boolean;
  search(request: WebSearchRequest): Promise<WebSearchResult[]>;
}

export interface WebSearchResponse {
  provider?: string;
  fallbackUsed: boolean;
  results: WebSearchResult[];
  error?: string;
}
