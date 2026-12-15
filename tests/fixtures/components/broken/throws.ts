// 故意在模块顶层抛错：模拟项目脚本 import 失败（语法/依赖/运行期错误）。
throw new Error('fixture: 组件脚本加载失败');
