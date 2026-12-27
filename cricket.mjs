export const MAX_OVERS = 20;
export const teams = ['Mumbai Meteors', 'Delhi Falcons'];
export const players = [
  ['Aarav Sharma', 'Dev Mehta', 'Kabir Rao', 'Ishan Patel', 'Rohan Joshi', 'Neil Shah', 'Yash Desai', 'Vihaan Naik', 'Aditya More', 'Reyansh Kale', 'Om Kulkarni'],
  ['Arjun Verma', 'Dhruv Singh', 'Kunal Sethi', 'Rishi Gupta', 'Sameer Malik', 'Jay Bhatia', 'Sahil Kapoor', 'Aryan Khanna', 'Krish Sood', 'Parth Jain', 'Veer Yadav']
];
export const initial = (innings = 1, game = 1, target = null) => ({
  innings, game, target, runs: 0, wickets: 0, legal: 0, overRuns: 0,
  striker: 0, partner: 1, next: 2, overs: '0.0', runRate: 0
});
export const buckets = ['0-5', '6-10', '11+'];
export function points(bucket, runs) {
  const distance = Math.abs(buckets.indexOf(bucket) - (runs <= 5 ? 0 : runs <= 10 ? 1 : 2));
  return [10, 3, 0][distance];
}
export function nextDelivery(previous, outcome) {
  let score = previous ? structuredClone(previous.score) : initial();
  if (previous?.inningsEnded) {
    score = score.innings === 1 ? initial(2, score.game, score.runs + 1) : initial(1, score.game + 1);
  }
  const { game, innings } = score;
  const over = Math.floor(score.legal / 6) + 1;
  const batter = players[innings - 1][score.striker];
  const legal = outcome !== 'wide' && outcome !== 'no-ball';
  const wicket = outcome === 'wicket';
  const batRuns = typeof outcome === 'number' ? outcome : 0;
  const runs = legal ? batRuns : 1;
  score.legal += Number(legal);
  score.wickets += Number(wicket);
  score.runs += runs;
  score.overRuns += runs;
  if (wicket && score.next < 11) score.striker = score.next++;
  if (batRuns % 2) [score.striker, score.partner] = [score.partner, score.striker];
  const overEnded = legal && score.legal % 6 === 0;
  const inningsEnded = score.wickets === 10 || score.legal === MAX_OVERS * 6 || score.runs >= (score.target ?? Infinity);
  const overRuns = score.overRuns;
  if (overEnded) {
    score.overRuns = 0;
    [score.striker, score.partner] = [score.partner, score.striker];
  }
  score.overs = Math.floor(score.legal / 6) + '.' + score.legal % 6;
  score.runRate = score.legal ? Number((score.runs * 6 / score.legal).toFixed(2)) : 0;
  return { game, innings, over, batter, legal, wicket, batRuns, runs, outcome, score, overEnded, inningsEnded, overRuns };
}
export function predictionWindow(ball) {
  if (!ball) return { game: 1, innings: 1, over: 1, open: true };
  const { game, innings, over, overEnded, inningsEnded } = ball;
  if (inningsEnded) return innings === 1
    ? { game, innings: 2, over: 1, open: true }
    : { game: game + 1, innings: 1, over: 1, open: true };
  return { game, innings, over: over + 1, open: over < MAX_OVERS };
}
export function describe(ball) {
  if (ball.wicket) return ball.batter + ' is out.';
  if (!ball.legal) return 'One extra for a ' + ball.outcome + '.';
  if (!ball.runs) return 'A dot ball to ' + ball.batter + '.';
  return ball.batter + ' scores ' + ball.runs + (ball.runs === 1 ? ' run.' : ' runs.');
}
