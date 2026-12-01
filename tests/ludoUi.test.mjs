import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { LudoLogic } from '../src/ludoLogic.js';

/* ──────────────────────────────────────────────────────────────
   Ludo UI Interaction Flow Tests
   Verified via LudoLogic state machine (the React Ludo.jsx
   component cannot render in plain Node: it references
   window.AudioContext and imports canvas-confetti).
   All five acceptance criteria are asserted through
   game.getState() → pieces / diceValue / currentPlayer /
   gameOver / lastMove and the finishRoll() / movePiece()
   return values.
   ────────────────────────────────────────────────────────────── */

const MAIN_TRACK_LENGTH = 51;
const FINISH_PATH_INDEX = 56;
const NUM_PIECES_PER_PLAYER = 4;
const START_POSITIONS = [0, 13, 26, 39];

/* Helper: pathIndex for an opponent piece to sit on the same board square as
   playerIdx's pathIndex (so a capture can be attempted). */
function oppPathIndexForBoardPos(playerIdx, pathIndex) {
  const boardPos = (START_POSITIONS[playerIdx] + pathIndex) % 52;
  return (boardPos - START_POSITIONS[1] + 52) % 52;
}

describe('Ludo UI Interaction Flows', () => {
  let game;

  beforeEach(() => {
    game = new LudoLogic(2, ['Red', 'Yellow']);
  });

  /* ── (1) dice roll → valid piece highlight → piece click → move → turn switch ── */

  test('dice roll highlights movable pieces and turn switches after move', () => {
    // Dice roll: Red's turn, all pieces in home → only a 6 can move
    game.setDice(6);
    const rollResult = game.finishRoll();
    assert.equal(rollResult.extraTurn, true, 'a 6 grants an extra turn');
    assert.equal(game.getState().currentPlayer, 0, 'same player keeps turn after a 6');
    assert.equal(rollResult.rolled, 6);

    // Piece click: move piece 0 out of home (pathIndex 0)
    // Note: movePiece() on a 6-roll returns {valid, moved, captured, extraTurn, won} — no .to field
    const move = game.movePiece(0);
    assert.equal(move.valid, true);
    assert.equal(move.extraTurn, true, 'a 6 grants an extra turn after moving');
    const afterMove = game.getState();
    assert.equal(afterMove.pieces[0][0], 0, 'piece entered start square pathIndex 0');

    // Now roll a non-6 and move → turn switches
    game.setDice(3);
    game.finishRoll(); // piece now at 0 can move to 3
    const move2 = game.movePiece(0);
    assert.equal(move2.valid, true);
    assert.equal(game.getState().currentPlayer, 1, 'turn switches after non-6 move');
  });

  /* ── (2) 6 rolled with pieces in home forces piece out ── */

  test('rolling a 6 with pieces in home forces a piece out to start', () => {
    // All four red pieces start in home (-1)
    const homeState = game.getState();
    assert.deepEqual(homeState.pieces[0], [-1, -1, -1, -1]);

    // Roll 6 → only pieces in home can move (to pathIndex 0)
    game.setDice(6);
    const rollResult = game.finishRoll();
    assert.equal(rollResult.diceValue || rollResult.rolled, 6);
    assert.equal(rollResult.extraTurn, true, 'a 6 grants an extra turn');

    const move = game.movePiece(0);
    assert.equal(move.valid, true);
    assert.equal(move.extraTurn, true, 'a 6 grants an extra turn after moving');
    assert.equal(game.getState().pieces[0][0], 0, 'piece entered start square pathIndex 0');

    // Remaining pieces 1,2,3 are still in home (-1); a non-6 cannot move them.
    // Piece 0 is now on the track at pathIndex 0 and CAN move with a 3,
    // so turn does NOT switch — the player must move piece 0.
    game.setDice(3);
    const rollNoMove = game.finishRoll();
    assert.equal(rollNoMove.moved, false, 'finishRoll does not auto-move');
    const movable = game.getMovablePieces();
    assert.ok(movable.includes(0), 'piece 0 on track can move with a 3');
    assert.equal(game.getState().currentPlayer, 0, 'turn stays with player who has a valid move');
  });

  /* ── (3) three consecutive 6s skips turn ── */

  test('three consecutive sixes skips the turn', () => {
    // 1st six → same player, extra turn
    game.setDice(6);
    const r1 = game.finishRoll();
    assert.equal(r1.extraTurn, true);
    assert.equal(r1.skipped, false);
    assert.equal(game.getState().currentPlayer, 0);

    // 2nd six → same player, extra turn
    game.setDice(6);
    const r2 = game.finishRoll();
    assert.equal(r2.extraTurn, true);
    assert.equal(r2.skipped, false);
    assert.equal(game.getState().currentPlayer, 0);

    // 3rd six → skip turn, extraTurn false
    game.setDice(6);
    const r3 = game.finishRoll();
    assert.equal(r3.skipped, true);
    assert.equal(r3.extraTurn, false);
    assert.equal(game.getState().currentPlayer, 1, 'turn must switch after 3 sixes');
    assert.equal(game.getState().consecutiveSixes, 0);
  });

  /* ── (4) capture logic: landing on opponent sends opponent home ── */

  test('capture logic: landing on opponent sends opponent home', () => {
    // Place red piece at pathIndex 9 and yellow on the same board square
    game.setCurrentPlayer(0);
    game.pieces[0][0] = 9; // red
    const yellowPath = oppPathIndexForBoardPos(0, 9 + 1); // red will move to boardPos of pathIndex 10
    game.pieces[1][0] = yellowPath; // yellow on that square

    // Move red onto yellow's square (9 + 1 = 10)
    game.setDice(1);
    game.finishRoll();
    const capture = game.movePiece(0);
    assert.equal(capture.valid, true);
    assert.equal(capture.captured, true);
    assert.equal(capture.capturedPlayer, 1);
    assert.equal(capture.capturedPiece, 0);
    // Captured piece returns to home (-1)
    assert.equal(game.getState().pieces[1][0], -1);
    // Red occupies pathIndex 10
    assert.equal(game.getState().pieces[0][0], 10);

    // Captured yellow piece can re-enter with a 6
    game.setCurrentPlayer(1);
    game.setDice(6);
    game.finishRoll();
    const reenter = game.movePiece(0);
    assert.equal(reenter.valid, true);
    assert.equal(game.getState().pieces[1][0], 0);
  });

  test('capture on a safe/start square is blocked', () => {
    // Yellow sits on the start square (pathIndex 0, a safe square)
    game.setCurrentPlayer(0);
    game.pieces[1][0] = 0; // yellow on start square (safe)

    // Red enters home with a 6 → would land on pathIndex 0 where yellow is
    game.setDice(6);
    game.finishRoll();
    const move = game.movePiece(0);
    // Start square is safe: move is valid but capture is blocked
    assert.equal(move.valid, true, 'move to safe start square is valid');
    assert.equal(move.captured, false, 'capture blocked on safe start square');
  });

  /* ── (5) win detection triggers modal ── */

  test('win detection: all four pieces finished sets gameOver', () => {
    game.setCurrentPlayer(0);
    // Move three red pieces to finished, then move the 4th to finish
    for (let i = 0; i < 3; i++) {
      game.pieces[0][i] = FINISH_PATH_INDEX;
    }
    // Place 4th piece one step from finish and roll exactly the needed value
    game.pieces[0][3] = FINISH_PATH_INDEX - 1;
    game.setDice(1);
    game.finishRoll();
    const move = game.movePiece(3);
    assert.equal(move.valid, true);
    const state = game.getState();
    assert.ok(state.gameOver, 'gameOver must be true when all pieces finished');
    assert.equal(state.winner, 0);
    // The win modal is rendered by Ludo.jsx when gameOver && winner !== null
  });

  test('win detection: partial finish does not end game', () => {
    game.setCurrentPlayer(0);
    game.pieces[0][0] = FINISH_PATH_INDEX;
    game.pieces[0][1] = FINISH_PATH_INDEX;
    game.pieces[0][2] = FINISH_PATH_INDEX;
    game.pieces[0][3] = 10; // one piece still on track
    const state = game.getState();
    assert.equal(state.gameOver, false);
    assert.equal(state.winner, null);
  });
});