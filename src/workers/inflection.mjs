// Conservative nominal endings for Russian FTS candidates. Require a shared
// stem on whole tokens, so a prefix alone never qualifies as a match.
const russian = /^[\u0430-\u044f\u0451]+$/u;
const ending = /(?:\u0430\u043c\u0438|\u044f\u043c\u0438|\u0438\u044f\u043c|\u0438\u044f\u0445|\u0430\u0445|\u044f\u0445|\u0430\u043c|\u044f\u043c|\u043e\u043c|\u0435\u043c|\u043e\u0432|\u0435\u0432|\u0435\u0439|\u043e\u0439|\u043e\u044e|\u0435\u044e|[\u0430\u044f\u0438\u044b\u0435\u043e\u0443\u044e\u044c\u0439])$/u;
export function nominal(word) {
    if (!russian.test(word))
        return undefined;
    const stem = word.replace(ending, '');
    const short = stem.length === 2 &&
        /\u0438$/u.test(stem) &&
        /^(?:\u0439|\u044f|\u044e|\u0435\u043c|\u0438|\u0435\u0432)$/u.test(word.slice(2));
    return stem.length >= 3 || short ? stem : undefined;
}
