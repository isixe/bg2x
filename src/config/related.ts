export interface RelatedProject {
  name: string;
  url: string;
  i18nKey: string;
  /**
   * Remote logo URL. Must be CORS-enabled because COEP (require-corp) blocks
   * opaque cross-origin image responses.
   */
  favicon: string;
}

export const RELATED_PROJECTS: RelatedProject[] = [
  {
    name: 'bgx',
    url: 'https://bgx.itea.dev/',
    i18nKey: 'bgx',
    favicon: 'https://bgx.itea.dev/favicon.png',
  },
  {
    name: 'ImageDash',
    url: 'https://image-dash.itea.dev/',
    i18nKey: 'imageDash',
    favicon: 'https://image-dash.itea.dev/favicon.ico',
  },
  {
    name: 'PicNook',
    url: 'https://picnook.itea.dev/',
    i18nKey: 'picnook',
    favicon: 'https://picnook.itea.dev/favicon.png',
  },
  {
    name: 'InpaintX',
    url: 'https://inpaintx.itea.dev/',
    i18nKey: 'inpaintx',
    favicon: 'https://inpaintx.itea.dev/favicon.png',
  },
];
