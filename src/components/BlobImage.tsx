import { useCallback, type ComponentProps } from 'react'

/** An image from a blob, which is let go when the image is. */
export function BlobImage({ blob, ...props }: Omit<ComponentProps<'img'>, 'src' | 'ref'> & { blob: Blob }) {
  const show = useCallback(
    (image: HTMLImageElement) => {
      const url = URL.createObjectURL(blob)
      image.src = url
      return () => URL.revokeObjectURL(url)
    },
    [blob],
  )
  return <img ref={show} {...props} />
}
