/** 外部オリジンの画像は WebGL に渡すため crossOrigin="anonymous" で取得する必要がある（自サイト相対パスは不要）。 */
export function needsCrossOrigin(src: string): boolean {
  return /^(https?:)?\/\//i.test(src);
}
