import { Navigate, useSearchParams } from 'react-router-dom';
import { DEFAULT_PANORAMA, PANORAMA_BY_ID, placePath } from '../pool/catalog';

/** Addresses from before (/view?imageId=ph-colosseum). */
export default function OldViewLink() {
  const [params] = useSearchParams();
  const id = params.get('imageId') || DEFAULT_PANORAMA.id, at = params.get('at');
  return <Navigate replace to={PANORAMA_BY_ID.has(id) ? `${placePath(id)}${at ? `?at=${encodeURIComponent(at)}` : ''}` : `/${encodeURIComponent(id)}`} />;
}
