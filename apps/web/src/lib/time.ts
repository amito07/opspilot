/** Such as 2027-01-01 10:04 UTC. Reports and logs are in UTC too. */
export function formatUtc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}
