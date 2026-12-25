// QR fixture, printed on the same white rectangle as a black-frame target.
export const code = (
  '1fc597f 1046f41 175545d 1755e5d 175395d 1053641 1fd557f 19500 17c187c cbf822 876f9b ' +
  '795521 1d540d7 1a2592a 13c0f7b 17bd8b1 11e97f4 18318 1fc7157 1052519 17563f7 1751ddf 1750d0d 1045b39 1fd547f'
)
  .split(' ')
  .map((bits) => parseInt(bits, 16))

// Independently generated version 2-L symbol for the printed card URL.
// The user's photo and its metadata are never part of the test fixtures.
export const cardCode = (
  '1fd897f 1040841 1753a5d 175be5d 175e75d 1049141 1fd557f 9300 1e5279d e3b8a2 18e35b0 ' +
  'b21a6c 1edbf57 2dff1 dd14d6 133e7f1 5509ff 17915 1fc4957 104c312 174c5fb 17528df 175e956 1057c94 1fdb83f'
)
  .split(' ')
  .map((bits) => parseInt(bits, 16))
