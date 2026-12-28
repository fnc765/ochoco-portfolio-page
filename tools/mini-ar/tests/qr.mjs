// QR fixture, printed on the same white rectangle as a black-frame target.
export const code = (
  '1fc597f 1046f41 175545d 1755e5d 175395d 1053641 1fd557f 19500 17c187c cbf822 876f9b ' +
  '795521 1d540d7 1a2592a 13c0f7b 17bd8b1 11e97f4 18318 1fc7157 1052519 17563f7 1751ddf 1750d0d 1045b39 1fd547f'
)
  .split(' ')
  .map((bits) => parseInt(bits, 16))

export { cardCode } from '../src/card-code.js'
