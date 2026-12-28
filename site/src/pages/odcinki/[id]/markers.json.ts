import { getEntries, getEpisodeFiles } from '../../../lib/data';
import { buildProgram, type ProgramMarker } from '../../../lib/program';

export async function getStaticPaths() {
  const [entries, files] = await Promise.all([getEntries({ includeHidden: true }), getEpisodeFiles()]);
  return entries.map((entry) => ({
    params: { id: entry.id.slice(0, 8) },
    props: { markers: buildProgram(files.get(entry.id)).markers },
  }));
}

export function GET({ props }: { props: { markers: ProgramMarker[] } }) {
  return new Response(JSON.stringify(props.markers), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
