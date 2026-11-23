export interface ImageInput {
  url: string;
  contentType?: string;
}

export interface ImageUnderstandingProvider {
  describe(images: ImageInput[], userPrompt?: string): Promise<string>;
}
