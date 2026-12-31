import { notFound } from 'next/navigation';
import { serverEnv } from '@/env';
import { StatesGallery } from './gallery';

/** Development-only (01-frontend §8). */
export default function StatesPage() {
  if (serverEnv.APP_ENV === 'production' || serverEnv.APP_ENV === 'staging') notFound();
  return <StatesGallery />;
}
