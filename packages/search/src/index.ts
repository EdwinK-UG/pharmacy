export interface SearchHit {
  productId: string;
  score: number;
}

export interface ProductSearchEngine {
  search(query: string, limit?: number): SearchHit[];
}
