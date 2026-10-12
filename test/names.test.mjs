import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clientToken, typeToken, clientFolderName, extOf, prefixFor, buildName, nextNumber, GROUPS,
} from '../src/names.js';

test('client token is the name before the address', () => {
  assert.equal(clientToken('Jachowicz – 123 Main St, Pullman MI'), 'Jachowicz');
  assert.equal(clientToken('Van Der Berg - 9 Lake Rd'), 'VanDerBerg');
  assert.equal(clientToken('2099 Ottawa Beach Road'), '2099OttawaBeachRoad');
});

test('project type token drops spaces', () => {
  assert.equal(typeToken('Main House'), 'MainHouse');
  assert.equal(typeToken('Pool House'), 'PoolHouse');
});

test('new client folder follows "Client Name – Address"', () => {
  assert.equal(clientFolderName(' Smith ', ' 45 Lake Rd '), 'Smith – 45 Lake Rd');
});

test('extensions are lowercased and kept', () => {
  assert.equal(extOf('IMG_0001.JPG'), 'jpg');
  assert.equal(extOf('clip.MP4'), 'mp4');
  assert.equal(extOf('noext'), '');
});

test('file names match the SOP examples', () => {
  const k = prefixFor('Jachowicz – 123 Main St', 'Main House', 'Kitchen');
  assert.equal(buildName(k, 1, 'jpg'), 'Jachowicz_MainHouse_Kitchen_01.jpg');
  const p = prefixFor('Jachowicz – 123 Main St', 'Pool House', 'Kitchen');
  assert.equal(buildName(p, 1, 'jpg'), 'Jachowicz_PoolHouse_Kitchen_01.jpg');
  const ext = GROUPS.Exterior[1].token;
  assert.equal(buildName(prefixFor('Jachowicz – x', 'Main House', ext), 1, 'jpg'), 'Jachowicz_MainHouse_ExtFrontEntrance_01.jpg');
  const int = GROUPS.Interior[0].token;
  assert.equal(buildName(prefixFor('Jachowicz – x', 'Main House', int), 1, 'jpg'), 'Jachowicz_MainHouse_IntFrontEntrance_01.jpg');
  const drone = GROUPS.Aerial[1].token;
  assert.equal(buildName(prefixFor('Jachowicz – x', 'Main House', drone), 1, 'mp4'), 'Jachowicz_MainHouse_DroneVideo_01.mp4');
});

test('numbers keep counting past what is already in the folder', () => {
  const prefix = 'Jachowicz_MainHouse_Kitchen';
  assert.equal(nextNumber([], prefix), 1);
  assert.equal(nextNumber(['Jachowicz_MainHouse_Kitchen_01.jpg', 'Jachowicz_MainHouse_Kitchen_07.jpg'], prefix), 8);
  assert.equal(nextNumber(['Jachowicz_MainHouse_Bedrooms_09.jpg', 'IMG_1234.jpg'], prefix), 1);
  assert.equal(buildName(prefix, 12, 'jpg'), 'Jachowicz_MainHouse_Kitchen_12.jpg');
  assert.equal(buildName(prefix, 123, 'jpg'), 'Jachowicz_MainHouse_Kitchen_123.jpg');
});
