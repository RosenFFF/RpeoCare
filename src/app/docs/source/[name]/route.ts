import { readFileSync } from 'node:fs';
import path from 'node:path';
import { docChapters, referenceFiles } from '@/features/product-docs/catalog';
import { readChapterSource } from '@/features/product-docs/doc-source';

export const dynamic = 'force-static';
export const dynamicParams = false;

export function generateStaticParams() {
  return [...docChapters.map(chapter => chapter.slug || 'index'), ...referenceFiles].map(name => ({ name }));
}

export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const chapter = docChapters.find(item => (item.slug || 'index') === name);
  const reference = referenceFiles.find(item => item === name);
  const text = chapter ? readChapterSource(chapter) : reference ? readFileSync(path.join(process.cwd(), 'docs', reference + '.md'), 'utf8') : null;
  return text === null ? new Response(null, { status: 404 }) : new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
}
